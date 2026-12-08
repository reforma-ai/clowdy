import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import {
    attachAnnotationEvidence,
    evidencePng,
    readAnnotationEvidence,
} from '@clowdy/protocol/browserAnnotationEvidence';

import { promptImages } from '../src/engine/acp/prompt-images';

import type { AnnotationEvidence } from '@clowdy/protocol/browserAnnotationEvidence';

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
    'base64'
);
const dirs: string[] = [];
afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(bytes: Buffer = png) {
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

const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
function capture(x: number, kind: 'element' | 'text' | 'regions' = 'element'): AnnotationEvidence {
    const rect = { x, y: 30, width: 10, height: 10 };
    return {
        version: 1,
        page: { url: 'https://example.test', document, frame: document },
        viewport: { width: 100, height: 60 },
        scrollX: 0,
        scrollY: 0,
        layoutEpoch: 0,
        zoom: 1,
        width: 100,
        height: 60,
        pixels: Buffer.alloc(100 * 60 * 4, 255),
        target:
            kind === 'element'
                ? { kind, rect }
                : kind === 'text'
                  ? { kind, rects: [rect], text: 'Selected' }
                  : { kind, rects: [rect] },
    };
}
async function captured(e: AnnotationEvidence) {
    return { ...(await fixture(attachAnnotationEvidence(evidencePng(e), e))), annotation: true };
}
const imageBlocks = (blocks: Awaited<ReturnType<typeof promptImages>>) => blocks.filter(b => b.type === 'image');

describe('historical browser evidence grouping at dispatch', () => {
    test('combines element, text and region marks with explicit original path mapping', async () => {
        const files = await Promise.all([capture(5), capture(35, 'text'), capture(65, 'regions')].map(captured));
        const blocks = await promptImages('comments', files, true);
        expect(imageBlocks(blocks)).toHaveLength(1);
        for (const [i] of files.entries()) expect(JSON.stringify(blocks)).toContain(`Mark ${i + 1}:`);
        for (const file of files) expect(JSON.stringify(blocks)).toContain(file.path);
        const merged = imageBlocks(blocks)[0]!;
        expect(merged.data).not.toBe(Buffer.from(await Bun.file(files[0]!.path).arrayBuffer()).toString('base64'));
        const bytes = Buffer.from(merged.data, 'base64');
        expect(readAnnotationEvidence(bytes)).toBeUndefined();
        const data: Buffer[] = [];
        for (let offset = 8; offset < bytes.length; ) {
            const length = bytes.readUInt32BE(offset);
            if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT')
                data.push(bytes.subarray(offset + 8, offset + 8 + length));
            offset += length + 12;
        }
        const rows = inflateSync(Buffer.concat(data));
        const pixel = (x: number, y: number) => [...rows.subarray(y * 401 + 1 + x * 4, y * 401 + 1 + x * 4 + 4)];
        // Every selection has an accent outline, including the text and region targets.
        for (const x of [5, 35, 65]) expect(pixel(x, 30)).toEqual([109, 106, 248, 255]);
        // White glyph pixels distinguish the 1, 2 and 3 badges from their accent backgrounds.
        expect(pixel(11, 16)).toEqual([109, 106, 248, 255]);
        expect(pixel(13, 16)).toEqual([255, 255, 255, 255]);
        expect(pixel(41, 16)).toEqual([255, 255, 255, 255]);
        expect(pixel(71, 22)).toEqual([109, 106, 248, 255]);
        expect(pixel(75, 22)).toEqual([255, 255, 255, 255]);
    });
    test('ignores unselected animation but compares both selected areas across captures', async () => {
        const a = capture(5),
            b = capture(35);
        b.pixels[0] = 0;
        b.page.title = 'Unselected animated title';
        expect(imageBlocks(await promptImages('', [await captured(a), await captured(b)], true))).toHaveLength(1);
        // The later screenshot changed content selected only in the earlier capture.
        b.pixels[(32 * 100 + 8) * 4] = 0;
        expect(imageBlocks(await promptImages('', [await captured(a), await captured(b)], true))).toHaveLength(2);
    });
    test('retains separate scroll, viewport, navigation and zoom states', async () => {
        const a = capture(5);
        const changes: Partial<AnnotationEvidence>[] = [
            { scrollY: 1 },
            { layoutEpoch: 1 },
            { scrollX: 1 },
            { viewport: { width: 101, height: 60 } },
            { zoom: 1.1 },
            { page: { ...a.page, document: { kind: 'opaque', generation: '22345678-1234-4123-8123-123456789abc' } } },
        ];
        for (const change of changes)
            expect(
                imageBlocks(
                    await promptImages('', [await captured(a), await captured({ ...capture(35), ...change })], true)
                )
            ).toHaveLength(2);
    });
    test('deletion, queue editing and retry derive new mapping without changing originals', async () => {
        const a = await captured(capture(5)),
            b = await captured(capture(35)),
            c = await captured(capture(65));
        const first = await promptImages('', [a, b, c], true);
        expect(imageBlocks(first)).toHaveLength(1);
        const edited = await promptImages('', [c, a], true);
        expect(imageBlocks(edited)).toHaveLength(1);
        expect(JSON.stringify(edited)).not.toContain(b.path);
        expect(edited[1]).toEqual({
            type: 'text',
            text: `Combined historical browser evidence. Numbered marks map to original screenshot paths:\nMark 1: ${JSON.stringify(c.path)}\nMark 2: ${JSON.stringify(a.path)}`,
        });
        expect(await promptImages('', [c, a], true)).toEqual(edited);
        expect(imageBlocks(await promptImages('', [a], true))[0]!.data).toBe(
            Buffer.from(await Bun.file(a.path).arrayBuffer()).toString('base64')
        );
    });
    test('declines decode beyond its remaining memory budget and unsupported PNG formats', async () => {
        const e = capture(5);
        const bytes = attachAnnotationEvidence(evidencePng(e), e);
        expect(readAnnotationEvidence(bytes)?.pixels.equals(e.pixels)).toBe(true);
        expect(readAnnotationEvidence(bytes, e.pixels.length - 1)).toBeUndefined();
        const interlaced = Buffer.from(bytes);
        interlaced[28] = 1;
        interlaced.writeUInt32BE(crc32(interlaced.subarray(12, 29)), 29);
        expect(readAnnotationEvidence(interlaced)).toBeUndefined();
        expect(attachAnnotationEvidence(evidencePng(e), { ...e, zoom: NaN })).toEqual(evidencePng(e));
    });
    test('legacy and corrupted optional evidence stay separate, and overlapping labels fall back', async () => {
        const a = await captured(capture(5));
        const legacy = { ...(await fixture(evidencePng(capture(35)))), annotation: true };
        expect(imageBlocks(await promptImages('', [a, legacy], true))).toHaveLength(2);
        expect(imageBlocks(await promptImages('', [a, await captured(capture(8))], true))).toHaveLength(2);
        const bad = Buffer.from(await Bun.file(a.path).arrayBuffer());
        const offset = bad.indexOf(Buffer.from('clOw'));
        bad[offset + 5] ^= 1;
        expect(readAnnotationEvidence(bad)).toBeUndefined();
        expect(
            imageBlocks(await promptImages('', [a, { ...(await fixture(bad)), annotation: true }], true))
        ).toHaveLength(2);
    });
});
