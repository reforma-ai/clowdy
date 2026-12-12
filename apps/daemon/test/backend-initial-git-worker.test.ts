import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { WorkerSpaceEnsurer } from '../src/backend/worker/spaceEnsure';
import { WorkerStore } from '../src/backend/worker/store';
import { teamWorktreeBase } from '../src/backend/worker/teamBase';
import { cleanTempDirs, makeRepo, startHarness, tempDir } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(cleanTempDirs);

async function fixture() {
    const h = await startHarness();
    cleanup.push(() => h.stop());
    const worker = new WorkerStore(tempDir('initial-git-worker'));
    cleanup.push(() => worker.close());
    const membership = {
        backendId: 'backend',
        machineId: 'machine',
        url: 'http://127.0.0.1:1',
        token: 'fixture',
        ca: null,
        createdAt: 1,
    };
    worker.saveMembership(membership);
    const managed = tempDir('initial-git-managed');
    const ensurer = new WorkerSpaceEnsurer(h.daemon.services, worker, managed);
    return { h, worker, membership, managed, ensurer };
}

test('space ensure refuses team repository without scoped preprovisioning and reuses mapped checkout', async () => {
    const f = await fixture();
    await expect(
        f.ensurer.ensure(f.membership, {
            spaceId: 'space',
            spaceName: 'Space',
            folders: [{ id: 'folder', name: 'Repo', git: { url: 'https://github.com/org/repo.git' } }],
            gitIdentities: { folder: 'team' },
        })
    ).rejects.toThrow();
    expect(existsSync(`${f.managed}/folders/backend/space/folder/.git`)).toBe(false);

    const root = makeRepo(tempDir('initial-git-prepared'), 'prepared');
    f.worker.mapFolder('backend', 'space', 'folder', root);
    const first = await f.ensurer.ensure(f.membership, {
        spaceId: 'space',
        spaceName: 'Space',
        folders: [{ id: 'folder', name: 'Repo', git: { url: 'https://github.com/org/repo.git' } }],
        gitIdentities: { folder: 'team' },
    });
    const second = await f.ensurer.ensure(f.membership, {
        spaceId: 'space',
        spaceName: 'Space',
        folders: [{ id: 'folder', name: 'Repo', git: { url: 'https://github.com/org/repo.git' } }],
        gitIdentities: { folder: 'team' },
    });
    expect(second.projectId).toBe(first.projectId);
    expect(first.folders).toHaveLength(1);
    expect(existsSync(`${f.managed}/folders/backend/space/folder/.git`)).toBe(false);
});

test('team base rejects another remote that was not authenticated by initial origin fetch', async () => {
    const root = makeRepo(tempDir('initial-team-unfetched-remote'), 'repo');
    expect(Bun.spawnSync(['git', 'update-ref', 'refs/remotes/upstream/main', 'HEAD'], { cwd: root }).exitCode).toBe(0);
    await expect(teamWorktreeBase(root, 'upstream/main')).rejects.toMatchObject({ code: 'forbidden' });
});

test.each(['/local/repo', 'file:///local/repo', 'ext::invalid', 'git://example.test/repo'])(
    'worker refuses nonremote folder source %s before provisioning',
    async url => {
        const f = await fixture();
        await expect(
            f.ensurer.ensure(f.membership, {
                spaceId: 'space',
                spaceName: 'Space',
                folders: [{ id: 'folder', name: 'Repo', git: { url } }],
                gitIdentities: { folder: 'personal' },
            })
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(existsSync(`${f.managed}/folders`)).toBe(false);
    }
);
