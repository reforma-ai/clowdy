import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { layoutRtk, RTK_VERSION, rtkLaidOut } from './rtk';

describe('the RTK runtime layout', () => {
    let root: string;
    let unpacked: string;
    let out: string;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-rtk-'));
        unpacked = path.join(root, 'unpacked');
        out = path.join(root, 'runtime');
        await mkdir(unpacked);
        await writeFile(path.join(unpacked, 'rtk'), 'binary');
        await writeFile(path.join(unpacked, 'LICENSE'), 'Apache-2.0');
    });

    afterEach(async () => rm(root, { recursive: true, force: true }));

    test('lays out the binary and its licence before marking the version current', async () => {
        await layoutRtk(unpacked, out, 'darwin-arm64');
        expect(await rtkLaidOut(out, 'darwin-arm64')).toBe(true);
        expect(await readFile(path.join(out, 'rtk-bin/rtk'), 'utf8')).toBe('binary');
        expect(await readFile(path.join(out, 'rtk-LICENSE'), 'utf8')).toBe('Apache-2.0');
        expect(await readFile(path.join(out, 'RTK_VERSION'), 'utf8')).toBe(`${RTK_VERSION}\n`);
    });

    test('a failed replacement is not reused on the next build', async () => {
        await layoutRtk(unpacked, out, 'darwin-arm64');
        await rm(path.join(unpacked, 'LICENSE'));
        await expect(layoutRtk(unpacked, out, 'darwin-arm64')).rejects.toThrow();
        expect(await rtkLaidOut(out, 'darwin-arm64')).toBe(false);
    });

    test('a missing licence invalidates an otherwise current layout', async () => {
        await layoutRtk(unpacked, out, 'darwin-arm64');
        await rm(path.join(out, 'rtk-LICENSE'));
        expect(await rtkLaidOut(out, 'darwin-arm64')).toBe(false);
    });
});
