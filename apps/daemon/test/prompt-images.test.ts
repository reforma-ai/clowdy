import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { promptImages } from '../src/engine/acp/prompt-images';

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
    'base64'
);
const dirs: string[] = [];
afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(bytes = png) {
    const dir = await mkdtemp(join(tmpdir(), 'clowdy-native-image-'));
    dirs.push(dir);
    const path = join(dir, 'image.png');
    await writeFile(path, bytes);
    return { path, mediaType: 'image/png', size: bytes.length };
}

describe('native image prompt blocks', () => {
    test('sends validated images with distinct paths when their names match', async () => {
        const file = await fixture();
        const other = await fixture();
        expect(await promptImages('hello', [file, other], true)).toEqual([
            { type: 'text', text: 'hello' },
            { type: 'text', text: `Attached image (attachment path: ${JSON.stringify(file.path)})` },
            { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
            { type: 'text', text: `Attached image (attachment path: ${JSON.stringify(other.path)})` },
            { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
        ]);
    });

    test('leaves text unchanged when the agent has no image capability', async () => {
        const file = await fixture();
        expect(await promptImages('read the file', [file], false)).toEqual([{ type: 'text', text: 'read the file' }]);
    });

    test('refuses a browser comment when the provider cannot receive its image', async () => {
        const file = { ...(await fixture()), annotation: true };
        await expect(promptImages('comment', [file], false)).rejects.toThrow('cannot receive browser comment images');
    });

    test('sends browser comment images before ordinary attachments', async () => {
        const ordinary = await fixture();
        const comment = { ...(await fixture()), annotation: true };
        const blocks = await promptImages('comment', [...Array(10).fill(ordinary), comment], true);
        expect(blocks[1]).toEqual({
            type: 'text',
            text: `Attached image (attachment path: ${JSON.stringify(comment.path)})`,
        });
        expect(blocks[2]).toEqual({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
    });

    test('refuses a browser comment whose image was replaced', async () => {
        const file = { ...(await fixture(Buffer.from('invalid'))), annotation: true };
        await expect(promptImages('comment', [file], true)).rejects.toThrow('could not be read');
    });

    test('keeps the path fallback for invalid, changed and unsupported files', async () => {
        const file = await fixture(Buffer.from('not an image'));
        expect(
            await promptImages(
                'path available',
                [file, { ...file, size: 1 }, { ...file, mediaType: 'image/svg+xml' }],
                true
            )
        ).toEqual([{ type: 'text', text: 'path available' }]);
    });

    test('leaves oversized files on the path fallback and sends later small images', async () => {
        const large = await fixture(Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]));
        const small = await fixture();
        const blocks = await promptImages('paths available', [large, small], true);
        expect(blocks.map(block => block.type)).toEqual(['text', 'text', 'image']);
        expect(blocks.at(-1)).toEqual({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
    });

    test('bounds total image bytes and large text before encoding', async () => {
        const file = await fixture(Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024 - png.length)]));
        const blocks = await promptImages('paths available', [file, file, file, file, file], true);
        expect(blocks.filter(block => block.type === 'image')).toHaveLength(2);
        const text = 'x'.repeat(4 * 1024 * 1024);
        expect(await promptImages(text, [file], true)).toEqual([{ type: 'text', text }]);
    });

    test('limits the number and dimensions of native images', async () => {
        const small = await fixture();
        const tooWide = Buffer.from(png);
        tooWide.writeUInt32BE(8001, 16);
        const wide = await fixture(tooWide);
        const maxWidth = Buffer.from(png);
        maxWidth.writeUInt32BE(8000, 16);
        const fits = await fixture(maxWidth);
        expect(
            (await promptImages('path available', [fits, wide], true)).filter(block => block.type === 'image')
        ).toHaveLength(1);
        expect(
            (await promptImages('paths available', [wide, ...Array(11).fill(small)], true)).filter(
                block => block.type === 'image'
            )
        ).toHaveLength(10);
    });

    test.skipIf(process.platform === 'win32')('does not follow a replaced attachment symlink', async () => {
        const file = await fixture();
        const link = join(file.path, '..', 'link.png');
        await symlink(file.path, link);
        expect(await promptImages('path available', [{ ...file, path: link }], true)).toEqual([
            { type: 'text', text: 'path available' },
        ]);
    });

    test.skipIf(process.platform === 'win32')('does not wait for a pipe that replaced an attachment', async () => {
        const file = await fixture();
        const pipe = join(file.path, '..', 'pipe.png');
        const result = Bun.spawnSync(['mkfifo', pipe]);
        expect(result.exitCode).toBe(0);
        expect(await promptImages('path available', [{ ...file, path: pipe }], true)).toEqual([
            { type: 'text', text: 'path available' },
        ]);
    });
});
