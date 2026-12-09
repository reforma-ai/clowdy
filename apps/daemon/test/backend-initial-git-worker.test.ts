import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { WorkerChats } from '../src/backend/worker/chats';
import { WorkerStore } from '../src/backend/worker/store';
import { teamWorktreeBase } from '../src/backend/worker/teamBase';
import { getWorkspace } from '../src/db/workspaces';
import { requireChat } from '../src/domain/chats';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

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
    worker.saveMembership({
        backendId: 'backend',
        machineId: 'machine',
        url: 'http://127.0.0.1:1',
        token: 'fixture',
        ca: null,
    });
    const managed = tempDir('initial-git-managed');
    const chats = new WorkerChats(h.daemon.services, worker, managed);
    const payload = {
        spaceName: 'Space',
        title: 'Chat',
        folders: [{ id: 'folder', git: { url: 'https://github.com/org/repo.git' } }],
        folderId: 'folder',
        workspace: { mode: 'root' as const },
    };
    const create = (body: unknown, owner = false) =>
        chats.ops['chat.create']!(body, {
            actor: { userId: 'member', owner },
            scope: { backendId: 'backend', machineId: 'machine', spaceId: 'space', chatId: 'chat' },
        });
    return { h, worker, managed, payload, create };
}
test('initial provisioning refuses no identity, shared personal identity and unmapped team before any clone', async () => {
    const f = await fixture();
    for (const payload of [
        f.payload,
        { ...f.payload, gitIdentities: { folder: 'personal' } },
        { ...f.payload, gitIdentities: { folder: 'team' } },
        { ...f.payload, gitIdentities: { folder: 'team', extra: 'team' } },
    ]) {
        await expect(Promise.resolve(f.create(payload))).rejects.toBeInstanceOf(Error);
        expect(f.worker.chatLink('backend', 'chat')).toBeUndefined();
        expect(existsSync(`${f.managed}/folders`)).toBe(false);
    }
});
test('shared member creates first local chat from scoped preprovisioned team mapping without native clone', async () => {
    const f = await fixture();
    const root = makeRepo(tempDir('initial-git-prepared'), 'prepared');
    f.worker.mapFolder('backend', 'space', 'folder', root);
    await expect(Promise.resolve(f.create({ ...f.payload, gitIdentities: { folder: 'team' } }))).resolves.toEqual({
        chatId: 'chat',
    });
    expect(f.worker.chatLink('backend', 'chat')).toMatchObject({ folderId: 'folder', gitIdentity: 'team' });
    expect(f.worker.chatLink('backend', 'chat')?.localChatId).toBeTruthy();
    expect(existsSync(`${f.managed}/folders`)).toBe(false);
});
test('team worktree rejects an unavailable remote base without native fetch', async () => {
    const f = await fixture();
    const root = makeRepo(tempDir('initial-git-worktree'), 'prepared');
    f.worker.mapFolder('backend', 'space', 'folder', root);
    await expect(
        Promise.resolve(
            f.create({
                ...f.payload,
                workspace: { mode: 'worktree', base: 'origin/main' },
                gitIdentities: { folder: 'team' },
            })
        )
    ).rejects.toBeInstanceOf(Error);
    expect(f.worker.chatLink('backend', 'chat')).toBeUndefined();
});
test('owner explicit personal identity may use its mapped repository', async () => {
    const f = await fixture();
    const source = makeRepo(tempDir('initial-git-personal'), 'source');
    f.worker.mapFolder('backend', 'space', 'folder', source);
    await expect(
        Promise.resolve(
            f.create(
                {
                    ...f.payload,
                    folders: f.payload.folders,
                    gitIdentities: { folder: 'personal' },
                },
                true
            )
        )
    ).resolves.toEqual({ chatId: 'chat' });
    expect(f.worker.chatLink('backend', 'chat')?.localChatId).toBeTruthy();
    expect(f.worker.chatLink('backend', 'chat')).toMatchObject({ folderId: 'folder', gitIdentity: 'personal' });
});

test('team worktree pins a locally available base commit instead of retaining a remote fetch target', async () => {
    const f = await fixture();
    const root = makeRepo(tempDir('initial-git-team-worktree'), 'prepared');
    f.worker.mapFolder('backend', 'space', 'folder', root);
    await f.create({ ...f.payload, workspace: { mode: 'worktree', base: 'main' }, gitIdentities: { folder: 'team' } });
    const link = f.worker.chatLink('backend', 'chat');
    expect(link).toBeDefined();
    const chat = requireChat(f.h.store, link!.localChatId);
    expect(chat.workspace).toBeDefined();
    expect(getWorkspace(f.h.store.db, chat.workspace!.id)?.base).toMatch(/^[a-f0-9]{40}$/);
});

test.each(['checkout', 'base'] as const)('team worktree pins the selected implicit %s policy', async policy => {
    const f = await fixture();
    const root = makeRepo(tempDir('initial-git-team-start'), 'prepared');
    git(root, 'switch', '-qc', 'next');
    git(root, 'commit', '--allow-empty', '-qm', 'Next');
    f.worker.mapFolder('backend', 'space', 'folder', root);
    f.h.ok('settings.setWorktreeStart', { value: policy });
    await f.create({ ...f.payload, workspace: { mode: 'worktree' }, gitIdentities: { folder: 'team' } });
    const chat = requireChat(f.h.store, f.worker.chatLink('backend', 'chat')!.localChatId);
    expect(getWorkspace(f.h.store.db, chat.workspace!.id)?.base).toBe(
        git(root, 'rev-parse', policy === 'checkout' ? 'next' : 'main')
    );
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
            Promise.resolve(
                f.create(
                    {
                        ...f.payload,
                        folders: [{ id: 'folder', git: { url } }],
                        gitIdentities: { folder: 'personal' },
                    },
                    true
                )
            )
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(existsSync(f.managed + '/folders')).toBe(false);
        expect(f.worker.chatLink('backend', 'chat')).toBeUndefined();
    }
);
