import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

import { readReleaseChannel, writeReleaseChannel } from './releaseChannel';

it('defaults to Stable and persists a channel across reads', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'release-channel-'));
    const file = path.join(dir, 'channel.json');
    try {
        expect(await readReleaseChannel(file)).toBe('stable');
        await writeReleaseChannel(file, 'dev');
        expect(await readReleaseChannel(file)).toBe('dev');
        await writeReleaseChannel(file, 'stable');
        expect(await readReleaseChannel(file)).toBe('stable');
        await writeFile(file, '{broken');
        expect(await readReleaseChannel(file)).toBe('stable');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
