import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { launchServerUpdate } from './auto-update-background';

test('manual systemd updates start in their own managed service', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clowdy-update-launch-'));
    const originalPath = process.env.PATH;
    const originalBackground = process.env.CLOWDY_SERVER_BACKGROUND;
    try {
        await writeFile(join(dir, 'systemd-run'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$UPDATE_LAUNCH_RECORD"\n', {
            mode: 0o700,
        });
        process.env.PATH = `${dir}:${originalPath}`;
        delete process.env.CLOWDY_SERVER_BACKGROUND;
        process.env.UPDATE_LAUNCH_RECORD = join(dir, 'args');
        expect(await launchServerUpdate('/managed/server', 42, 'fixture-id').exited).toBe(0);
        const args = (await readFile(join(dir, 'args'), 'utf8')).trim().split('\n');
        expect(args).toContain('--user');
        expect(args).toContain('--unit=clowdy-server-update-fixture-id');
        expect(args.slice(-5)).toEqual([
            '/managed/server/current/bin/clowdy-server',
            'server-update',
            '42',
            'fixture-id',
            String(process.pid),
        ]);
    } finally {
        process.env.PATH = originalPath;
        if (originalBackground === undefined) delete process.env.CLOWDY_SERVER_BACKGROUND;
        else process.env.CLOWDY_SERVER_BACKGROUND = originalBackground;
        delete process.env.UPDATE_LAUNCH_RECORD;
        await rm(dir, { recursive: true, force: true });
    }
});
