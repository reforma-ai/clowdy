import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getProject } from '../src/db/projects';
import { readSafeImage } from '../src/imageFiles';
import { cleanTempDirs, startHarness, tempDir } from './helpers';

afterAll(cleanTempDirs);

// Minimal valid 1x1 PNG.
const TINY_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
);
const TINY_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>';

describe('GET /v1/projects/:id/path/image', () => {
    test('serves raster and SVG images from the project folder and owner temp folder, and blocks non-images or invalid paths', async () => {
        const h = await startHarness();
        const tmpFile = join(tmpdir(), `clowdy-path-image-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
        const tmpTxt = join(tmpdir(), `clowdy-path-image-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);

        try {
            const project = h.openRepo();
            const folderId = getProject(h.daemon.services.store.db, project.id)!.folders[0]!.id;
            mkdirSync(join(project.path, 'docs'), { recursive: true });
            writeFileSync(join(project.path, 'docs', 'shot.png'), TINY_PNG);
            writeFileSync(join(project.path, 'docs', 'diagram.svg'), TINY_SVG);
            writeFileSync(
                join(project.path, 'docs', 'commented.svg'),
                `${'<!-- -->'.repeat(60)}<!DOCTYPE svg><!-- after --><svg xmlns="http://www.w3.org/2000/svg"></svg>`
            );
            writeFileSync(join(project.path, 'docs', 'fake.svg'), '<script>alert(1)</script>');
            writeFileSync(join(project.path, 'docs', 'notes.txt'), 'not an image');
            writeFileSync(tmpFile, TINY_PNG);
            writeFileSync(tmpTxt, 'secret text');

            // Symlink confinement check on readSafeImage directly.
            const sibling = tempDir();
            const siblingPng = join(sibling, 'sibling.png');
            writeFileSync(siblingPng, TINY_PNG);
            const escapedLink = join(project.path, 'docs', 'escape.png');
            symlinkSync(siblingPng, escapedLink);
            expect(await readSafeImage(escapedLink, project.path)).toBeUndefined();
            expect((await readSafeImage(join(project.path, 'docs', 'shot.png'), project.path))?.mimeType).toBe(
                'image/png'
            );

            const url = (path: string) =>
                `/v1/projects/${project.id}/path/image?folderId=${folderId}&path=${encodeURIComponent(path)}`;

            const pngRes = await h.fetch(url('docs/shot.png'));
            expect(pngRes.status).toBe(200);
            expect(pngRes.headers.get('content-type')).toBe('image/png');
            expect(pngRes.headers.get('x-content-type-options')).toBe('nosniff');
            expect(pngRes.headers.get('content-security-policy')).toContain('sandbox');
            expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(TINY_PNG);

            const svgRes = await h.fetch(url('./docs/diagram.svg'));
            expect(svgRes.status).toBe(200);
            expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');
            expect(svgRes.headers.get('content-security-policy')).toContain("default-src 'none'");
            expect(await svgRes.text()).toBe(TINY_SVG);

            const tmpRes = await h.fetch(url(tmpFile));
            expect(tmpRes.status).toBe(200);
            expect(tmpRes.headers.get('content-type')).toBe('image/png');

            expect((await h.fetch(url('docs/commented.svg'))).status).toBe(200);
            expect((await h.fetch(url('docs/fake.svg'))).status).toBe(404);
            expect((await h.fetch(url('docs/notes.txt'))).status).toBe(404);
            expect((await h.fetch(url('docs/missing.png'))).status).toBe(404);
            expect((await h.fetch(url(tmpTxt))).status).toBe(404);
            expect((await h.fetch(url('/etc/hosts'))).status).toBe(404);
            expect((await h.fetch(url('//attacker/share/x.png'))).status).toBe(400);
            expect((await h.fetch(url('\\\\attacker\\share\\x.png'))).status).toBe(400);
        } finally {
            rmSync(tmpFile, { force: true });
            rmSync(tmpTxt, { force: true });
            await h.stop();
        }
    });
});
