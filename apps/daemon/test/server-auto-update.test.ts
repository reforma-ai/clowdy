import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROUTES } from '@clowdy/protocol';

import { cleanTempDirs, startHarness } from './helpers';

afterAll(cleanTempDirs);

test.skipIf(process.platform !== 'linux')('an idle update reserves run admission until the updater exits', async () => {
    const h = await startHarness();
    const previous = process.env.CLOWDY_SERVER_DIR;
    process.env.CLOWDY_SERVER_DIR = h.config.dataDir;
    const updater = Bun.spawn(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore' });
    try {
        const challenge = randomUUID();
        const runs = h.daemon.services.runs;
        const create = () => runs.createRun({ project: h.personal, role: 'orchestrator', summary: 'Work' });
        const reserve = () =>
            h.fetch(ROUTES.prepareServerAutoUpdate, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ daemonPid: process.pid, updaterPid: updater.pid, challenge }),
            });
        const run = create();
        expect((await reserve()).status).toBe(503);
        await writeFile(join(h.config.dataDir, `.update-admission-${challenge}`), String(updater.pid), { mode: 0o600 });
        expect((await reserve()).status).toBe(409);
        runs.setStatus(run.id, 'cancelled');
        expect((await reserve()).status).toBe(204);
        expect(() => create()).toThrow(expect.objectContaining({ code: 'unavailable' }));
        expect(() => runs.resume(run.id)).toThrow(expect.objectContaining({ code: 'unavailable' }));
        expect(runs.activeCount()).toBe(0);

        updater.kill();
        await updater.exited;
        expect(runs.resume(run.id).status).toBe('queued');
    } finally {
        updater.kill();
        await updater.exited;
        if (previous === undefined) delete process.env.CLOWDY_SERVER_DIR;
        else process.env.CLOWDY_SERVER_DIR = previous;
        await h.stop();
    }
});

test('server update routes distinguish unsupported hosts and reject artifact inputs', async () => {
    const h = await startHarness();
    try {
        const status = await h.fetch(ROUTES.serverUpdate);
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({ supported: false });
        const rejected = await h.fetch(ROUTES.serverUpdate, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ version: 42, url: 'https://example.com/package' }),
        });
        expect(rejected.status).toBe(400);
    } finally {
        await h.stop();
    }
});

test('the release channel route takes only a known channel and answers null on a host that is not a managed server', async () => {
    const h = await startHarness();
    const choose = (body: unknown) =>
        h.fetch(ROUTES.serverReleaseChannel, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    try {
        const read = await h.fetch(ROUTES.serverReleaseChannel);
        expect({ status: read.status, body: await read.json() }).toEqual({ status: 200, body: null });
        const chosen = await choose({ channel: 'dev' });
        expect({ status: chosen.status, body: await chosen.json() }).toEqual({ status: 200, body: null });
        expect((await choose({ channel: 'beta' })).status).toBe(400);
        expect((await choose({ channel: 'dev', publicKey: 'key' })).status).toBe(400);
    } finally {
        await h.stop();
    }
});
