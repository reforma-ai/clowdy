import { afterAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { discardComputerCapture, pruneComputerCaptures, saveComputerCapture } from '../src/cli/computer-captures';
import { cleanTempDirs, tempDir } from './helpers';

afterAll(cleanTempDirs);

test('expired computer captures are removed while recent and unrelated files survive', async () => {
    const root = tempDir();
    const old = await saveComputerCapture({ mimeType: 'image/png', data: 'YQ==' }, root);
    const recent = await saveComputerCapture({ mimeType: 'image/jpeg', data: 'Yg==' }, root);
    const unrelated = join(root, 'clowdy-capture-unrelated');
    await mkdir(unrelated);
    await writeFile(join(unrelated, 'important'), 'keep');
    const past = new Date(Date.now() - 31 * 60 * 1000);
    await utimes(join(dirname(old), 'marker'), past, past);
    await pruneComputerCaptures(root);
    expect({
        old: existsSync(old),
        recent: existsSync(recent),
        unrelated: existsSync(join(unrelated, 'important')),
    }).toEqual({ old: false, recent: true, unrelated: true });
});

test('an explicitly named capture can be removed without deleting an unrelated file', async () => {
    const root = tempDir();
    const capture = await saveComputerCapture({ mimeType: 'image/png', data: 'YQ==' }, root);
    const other = join(root, 'important');
    await writeFile(other, 'keep');
    await expect(discardComputerCapture(other, root)).rejects.toThrow();
    await discardComputerCapture(capture, root);
    expect({ capture: existsSync(capture), other: existsSync(other) }).toEqual({ capture: false, other: true });
});
