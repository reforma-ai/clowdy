import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROUTES } from '@clowdy/protocol';

import { discoveryErrorMessage } from '../server/server-update';
import { cleanTempDirs, startHarness } from './helpers';

afterAll(cleanTempDirs);

test('discoveryErrorMessage preserves the failure reason cleanly', () => {
    expect(discoveryErrorMessage(new Error('The bundle manifest is not signed by the release key.'))).toBe(
        'The bundle manifest is not signed by the release key'
    );
    expect(discoveryErrorMessage(new Error('First sentence. Second sentence.'))).toBe(
        'First sentence. Second sentence.'
    );
    expect(discoveryErrorMessage(new Error('  Line one\n\nline two  '))).toBe('Line one line two');
    expect(discoveryErrorMessage(new Error('   '))).toBe('Could not check server releases');
    expect(discoveryErrorMessage(null)).toBe('Could not check server releases');
    expect(discoveryErrorMessage(new Error('a'.repeat(300)))).toBe(`${'a'.repeat(239)}…`);
    expect(discoveryErrorMessage(new Error('🚀'.repeat(250)))).toBe(`${'🚀'.repeat(239)}…`);
});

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
        const admitted = create();
        runs.setStatus(admitted.id, 'cancelled');
        for (const status of ['running', 'waiting_user', 'waiting_background', 'blocked'] as const) {
            runs.setStatus(run.id, status, { reason: 'Fixture work' });
            expect((await reserve()).status).toBe(409);
        }
        runs.setStatus(run.id, 'cancelled');
        const { chat } = h.ok('chat.create', { projectId: h.personal.id });
        h.store.db.query('UPDATE chats SET autopilot_pending = 1 WHERE id = ?').run(chat.id);
        expect((await reserve()).status).toBe(409);
        h.store.db.query('UPDATE chats SET autopilot_pending = 0 WHERE id = ?').run(chat.id);
        h.store.db
            .query(`INSERT INTO workflow_runs
            (id, project_id, origin_chat_id, name, description, phases, source, source_hash, state, limits, folder, created_at)
            VALUES ('update-idle-fixture', ?, ?, 'Work', '', '[]', '', '', 'queued', '{}', ?, ?)`)
            .run(h.personal.id, chat.id, h.config.dataDir, Date.now());
        expect((await reserve()).status).toBe(409);
        h.store.db.query("UPDATE workflow_runs SET state = 'running' WHERE id = 'update-idle-fixture'").run();
        expect((await reserve()).status).toBe(409);
        h.store.db.query("DELETE FROM workflow_runs WHERE id = 'update-idle-fixture'").run();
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

test.skipIf(process.platform !== 'linux')(
    'idle update reservation waits for Git writes and their follow-up gap',
    async () => {
        const h = await startHarness();
        const previous = process.env.CLOWDY_SERVER_DIR;
        process.env.CLOWDY_SERVER_DIR = h.config.dataDir;
        const updater = Bun.spawn(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore' });
        const gitInit = h.daemon.services.gitInit;
        const original = gitInit.init.bind(gitInit);
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        gitInit.init = async (...args) => {
            started.resolve();
            await finish.promise;
            return original(...args);
        };
        try {
            const folder = join(h.config.dataDir, 'repository');
            await mkdir(folder);
            const { project } = h.ok('project.add', { folders: [folder] });
            const challenge = randomUUID();
            await writeFile(join(h.config.dataDir, `.update-admission-${challenge}`), String(updater.pid));
            const reserve = () =>
                h.fetch(ROUTES.prepareServerAutoUpdate, {
                    method: 'POST',
                    body: JSON.stringify({ daemonPid: process.pid, updaterPid: updater.pid, challenge }),
                });
            const write = () =>
                h.fetch(`/v1/projects/${project.id}/git/init`, {
                    method: 'POST',
                    body: JSON.stringify({ folderId: project.folders[0].id }),
                });
            const pending = write();
            await started.promise;
            expect(h.daemon.services.runs.isIdle()).toBe(true);
            expect((await reserve()).status).toBe(409);
            finish.resolve();
            expect((await pending).status).toBe(200);
            expect((await reserve()).status).toBe(409);
            await Bun.sleep(1100);
            expect((await reserve()).status).toBe(204);
            expect((await write()).status).toBe(503);
            updater.kill();
            await updater.exited;
            expect((await write()).status).toBe(409);
            expect(h.daemon.services.runs.hasServerUpdateReservation()).toBe(false);
        } finally {
            finish.resolve();
            gitInit.init = original;
            updater.kill();
            await updater.exited;
            if (previous === undefined) delete process.env.CLOWDY_SERVER_DIR;
            else process.env.CLOWDY_SERVER_DIR = previous;
            await h.stop();
        }
    }
);
