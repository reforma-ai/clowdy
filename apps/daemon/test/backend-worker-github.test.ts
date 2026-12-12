import { afterAll, afterEach, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';

import { memberActor } from '../src/actor';
import { workerGitResolver } from '../src/backend/worker/github';
import { WorkerStore } from '../src/backend/worker/store';
import { executeCommandAsync } from '../src/commands';
import { cleanTempDirs, makeRepo, startHarness, tempDir } from './helpers';

import type { EphemeralGitScope } from '../src/backend/githubChannel';
import type { runTeamGit } from '../src/backend/githubOperations';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(cleanTempDirs);
async function fixture(worktree = false) {
    const h = await startHarness();
    cleanup.push(() => h.stop());
    const root = makeRepo(tempDir('team-worker-repo'), 'app');
    const { project } = h.ok('project.add', { folders: [root] });
    const tree = tempDir('team-worker-tree') + '/checkout';
    if (worktree)
        expect(Bun.spawnSync(['git', 'worktree', 'add', '-b', 'team-feature', tree], { cwd: root }).exitCode).toBe(0);
    const { chat } = await h.okAsync('chat.create', {
        projectId: project.id,
        folderId: project.folders[0].id,
        ...(worktree && { workspace: { mode: 'existing', path: tree } }),
    });
    const worker = new WorkerStore(tempDir('team-worker-state'));
    cleanup.push(() => worker.close());
    worker.saveMembership({
        backendId: 'backend',
        machineId: 'machine',
        url: 'http://127.0.0.1:1',
        token: 'pair-secret',
        ca: null,
    });
    worker.link(project.id, 'backend', 'space');
    worker.mapFolder('backend', 'space', 'folder', root);
    const scope = {
        backendId: 'backend',
        machineId: 'machine',
        actorUserId: 'member',
        actorOwner: true,
        spaceId: 'space',
        chatId: chat.id,
        folderId: 'folder',
        repository: 'org/repo',
        operation: 'fetch',
    } as EphemeralGitScope;
    const calls: Parameters<typeof runTeamGit>[0][] = [];
    const execute: typeof runTeamGit = async input => {
        calls.push(input);
    };
    return {
        h,
        worker,
        root,
        tree,
        scope,
        calls,
        resolve: workerGitResolver(h.daemon.services, worker, tempDir('team-worker-credentials'), execute),
    };
}
test('worker resolves pinned backend chat and explicit folder mapping before built-in fetch', async () => {
    const f = await fixture();
    await (await f.resolve(f.scope))('token', new AbortController().signal);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({
        repository: 'org/repo',
        operation: 'fetch',
        mapping: { cwd: realpathSync(f.root) },
        token: 'token',
    });
});
test('worker mapping replacement before credential use denies execution', async () => {
    const f = await fixture();
    const run = await f.resolve(f.scope);
    f.worker.mapFolder('backend', 'space', 'folder', tempDir('team-worker-other'));
    await expect(run('token', new AbortController().signal)).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.calls).toHaveLength(0);
});
test('worker rejects chat link from another Space and missing portable folder mapping', async () => {
    const f = await fixture();
    await expect(f.resolve({ ...f.scope, spaceId: 'other' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.resolve({ ...f.scope, folderId: 'other' } as EphemeralGitScope)).rejects.toMatchObject({
        code: 'forbidden',
    });
    expect(f.calls).toHaveLength(0);
});

test('team clone reuses provisioner managed clone and records its trusted portable folder mapping', async () => {
    const f = await fixture();
    const cloneScope = { ...f.scope, operation: 'clone', folderId: 'new-folder' } as EphemeralGitScope;
    let count = 0;
    const execute: typeof runTeamGit = async input => {
        count++;
        expect(input).toMatchObject({ operation: 'clone', repository: 'org/repo', token: 'secret' });
        const result = Bun.spawnSync(['git', 'clone', '--', f.root, input.mapping.cloneDestination!]);
        expect(result.exitCode).toBe(0);
        expect(
            Bun.spawnSync(['git', 'remote', 'set-url', 'origin', 'https://github.com/org/repo.git'], {
                cwd: input.mapping.cloneDestination!,
            }).exitCode
        ).toBe(0);
    };
    const resolve = workerGitResolver(
        f.h.daemon.services,
        f.worker,
        tempDir('team-clone-credentials'),
        execute,
        tempDir('team-clone-managed')
    );
    await (await resolve(cloneScope))('secret', new AbortController().signal);
    await (await resolve(cloneScope))('secret', new AbortController().signal);
    expect(count).toBe(1);
    expect(f.worker.folderLinks('backend', 'space').some(item => item.folderId === 'new-folder')).toBe(true);
});

test('team clone rejects an existing portable mapping to an unrelated repository', async () => {
    const f = await fixture();
    await expect(
        (await f.resolve({ ...f.scope, operation: 'clone' }))('secret', new AbortController().signal)
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.calls).toHaveLength(0);
});

test('root-mode chat cannot use a team token to push', async () => {
    const f = await fixture();
    expect(Bun.spawnSync(['git', 'switch', '-c', 'team-feature'], { cwd: f.root }).exitCode).toBe(0);
    await expect(f.resolve({ ...f.scope, operation: 'push' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.calls).toHaveLength(0);
});

test('worker permits the recorded worktree branch and refuses a later branch switch', async () => {
    const f = await fixture(true);
    const run = await f.resolve({ ...f.scope, operation: 'push' });
    await run('private-repository-token', new AbortController().signal);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].mapping).toMatchObject({ cwd: realpathSync(f.tree), pushBranch: 'team-feature' });
    expect(Bun.spawnSync(['git', 'switch', '-c', 'other-feature'], { cwd: f.tree }).exitCode).toBe(0);
    await expect(run('private-repository-token', new AbortController().signal)).rejects.toMatchObject({
        code: 'forbidden',
    });
    expect(f.calls).toHaveLength(1);
});

test('worker fails closed when actorOwner is missing or false on an owner chat and enforces member chat ownership', async () => {
    const f = await fixture();
    const { actorOwner: _, ...withoutOwnerFlag } = f.scope;
    await expect(f.resolve(withoutOwnerFlag)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.resolve({ ...f.scope, actorOwner: false })).rejects.toMatchObject({ code: 'forbidden' });

    const projectId = f.worker.projectOf('backend', 'space')!;
    const localFolderId = (
        f.h.store.db.query('SELECT id FROM project_folders WHERE project_id=?').get(projectId) as { id: string }
    ).id;
    const member = memberActor('backend', 'bob', new Set([projectId]));
    const created = (await executeCommandAsync(
        f.h.daemon.services,
        { requestId: 'member-chat-gh', type: 'chat.create', projectId, folderId: localFolderId, title: 'Bob chat' },
        member
    )) as { ok: true; data: { chat: { id: string } } };
    expect(created.ok).toBe(true);
    const bobChatId = created.data.chat.id;

    // Owner or another member cannot act on Bob's chat.
    await expect(
        f.resolve({ ...f.scope, chatId: bobChatId, actorUserId: 'alice', actorOwner: true })
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
        f.resolve({ ...f.scope, chatId: bobChatId, actorUserId: 'carol', actorOwner: false })
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Bob acting on Bob's own chat succeeds even with actorOwner: false.
    await (await f.resolve({ ...f.scope, chatId: bobChatId, actorUserId: 'bob', actorOwner: false }))(
        'token',
        new AbortController().signal
    );
    expect(f.calls).toHaveLength(1);
});

test('concurrent team clone calls for the same Space serialize without busy collision', async () => {
    const f = await fixture();
    const cloneScope = { ...f.scope, operation: 'clone', folderId: 'concurrent-folder' } as EphemeralGitScope;
    let count = 0;
    const execute: typeof runTeamGit = async input => {
        count++;
        await Bun.sleep(40);
        const result = Bun.spawnSync(['git', 'clone', '--', f.root, input.mapping.cloneDestination!]);
        expect(result.exitCode).toBe(0);
        expect(
            Bun.spawnSync(['git', 'remote', 'set-url', 'origin', 'https://github.com/org/repo.git'], {
                cwd: input.mapping.cloneDestination!,
            }).exitCode
        ).toBe(0);
    };
    const resolve = workerGitResolver(
        f.h.daemon.services,
        f.worker,
        tempDir('team-clone-concurrent-creds'),
        execute,
        tempDir('team-clone-concurrent-managed')
    );
    const [run1, run2] = await Promise.all([resolve(cloneScope), resolve(cloneScope)]);
    await Promise.all([run1('secret', new AbortController().signal), run2('secret', new AbortController().signal)]);
    expect(count).toBe(1);
    expect(f.worker.folderLinks('backend', 'space').some(item => item.folderId === 'concurrent-folder')).toBe(true);
});
