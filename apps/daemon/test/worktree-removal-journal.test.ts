import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getChat } from '../src/db/chats';
import { createChat } from '../src/domain/chats';
import { removeWorktree } from '../src/domain/workspaceRemoval';
import {
    assertChatAvailable,
    assertProjectChatsAvailable,
    assertWorkspaceAvailable,
    exclusive,
    pathKey,
} from '../src/domain/workspaces';
import { NativeWorktreeRemovalJournal, worktreeRemovalSnapshot } from '../src/domain/worktreeRemovalJournal';
import { cleanTempDirs, git, latch, makeRepo, startHarness, tempDir } from './helpers';

import type { Chat, Project } from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);
const harnesses: Harness[] = [];
afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop()));
});

async function setup() {
    const h = await startHarness();
    harnesses.push(h);
    const root = tempDir('removal-journal');
    const repo = makeRepo(root, 'repo');
    const tree = join(root, 'tree');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);
    const { project } = h.ok('project.add', { name: 'Journal', folders: [repo] }) as { project: Project };
    const { chat } = (await h.okAsync('chat.create', {
        projectId: project.id,
        workspace: { mode: 'existing', path: tree },
    })) as { chat: Chat };
    const journal = new NativeWorktreeRemovalJournal(h.daemon.services);
    const prepare = (id = 'operation', disposition: 'archive' | 'delete' = 'archive') =>
        journal.prepare(
            id,
            'fingerprint',
            project.id,
            chat.workspace!.id,
            worktreeRemovalSnapshot(h.store, project.id, chat.workspace!.id).localChatIds,
            disposition
        );
    return { h, repo, tree, project, chat, journal, prepare };
}

test('exact descendant closure is confirmed and successful archive is durable and never replays', async () => {
    const { h, repo, tree, project, chat, journal, prepare } = await setup();
    const child = h.store.tx(() =>
        createChat(h.store, {
            projectId: project.id,
            parentChatId: chat.id,
            title: 'Descendant',
        })
    );
    expect(() => journal.prepare('bad', 'fingerprint', project.id, chat.workspace!.id, [chat.id], 'archive')).toThrow(
        'chats linked'
    );
    const record = prepare();
    expect(record.localChatIds).toEqual([chat.id, child.id].sort());
    expect(() => assertChatAvailable(h.store, child.id)).toThrow('being removed');
    expect(() => assertWorkspaceAvailable(h.store, tree)).toThrow('unfinished removal');
    let admissions = 0;
    let atomic = false;
    h.store.beforeCommit = events => {
        if (events.some(event => event.data.type === 'chat.upserted')) {
            expect(journal.get(record.operationId)?.phase).toBe('local-disposed');
            atomic = true;
        }
    };
    const outcome = await journal.execute(record, async () => {
        admissions++;
    });
    h.store.beforeCommit = () => undefined;
    expect(outcome.phase).toBe('completed');
    expect(atomic).toBe(true);
    expect(existsSync(tree)).toBe(false);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();
    expect(getChat(h.store.db, child.id)?.archivedAt).toBeDefined();
    expect(git(repo, 'rev-parse', 'feature')).toBeTruthy();
    expect(
        (
            await new NativeWorktreeRemovalJournal(h.daemon.services).execute(record, async () => {
                admissions++;
            })
        ).phase
    ).toBe('completed');
    expect(admissions).toBe(1);
    expect(() => assertWorkspaceAvailable(h.store, tree)).not.toThrow();
});

test('admission denial has no filesystem or chat effect and releases durable reservation', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    const outcome = await journal.execute(record, async () => {
        throw new Error('Grant revoked');
    });
    expect(outcome.phase).toBe('refused');
    expect(outcome.error).toBe('Grant revoked');
    expect(existsSync(tree)).toBe(true);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(() => assertWorkspaceAvailable(h.store, tree)).not.toThrow();
});

test('native dirty and idle session safeguards refuse without removing or disposing', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    writeFileSync(join(tree, 'untracked.txt'), 'Keep this\n');
    const dirty = await journal.execute(prepare('dirty'), async () => {
        throw new Error('Must not reach admission');
    });
    expect(dirty.phase).toBe('refused');
    expect(dirty.error).not.toBe('Must not reach admission');
    expect(existsSync(tree)).toBe(true);
    rmSync(join(tree, 'untracked.txt'));
    h.store.assertIdleSessionsStopped = () => {
        throw new Error('Retained session');
    };
    const active = await journal.execute(prepare('active'), async () => undefined);
    expect(active.phase).toBe('refused');
    expect(active.error).toBe('Retained session');
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(existsSync(tree)).toBe(true);
});

test('interrupted removing remains uncertain and reserved even if the directory disappeared', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    h.store.db
        .query("UPDATE worktree_removal_journal SET phase = 'removing' WHERE operation_id = ?")
        .run(record.operationId);
    rmSync(tree, { recursive: true });
    const restarted = new NativeWorktreeRemovalJournal(h.daemon.services);
    let admissions = 0;
    expect(
        (
            await restarted.execute(record, async () => {
                admissions++;
            })
        ).phase
    ).toBe('uncertain');
    expect(
        (
            await restarted.execute(record, async () => {
                admissions++;
            })
        ).phase
    ).toBe('uncertain');
    expect(admissions).toBe(0);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(() => assertWorkspaceAvailable(h.store, tree)).toThrow('unfinished removal');
    expect(() => assertChatAvailable(h.store, chat.id)).toThrow('being removed');
});

test('explicit delete completes native chat disposition while preserving the branch', async () => {
    const { h, repo, tree, chat, journal, prepare } = await setup();
    expect((await journal.execute(prepare('delete', 'delete'), async () => undefined)).phase).toBe('completed');
    expect(existsSync(tree)).toBe(false);
    expect(getChat(h.store.db, chat.id)).toBeUndefined();
    expect(git(repo, 'rev-parse', 'feature')).toBeTruthy();
});

test('ordinary native removal cannot cancel workflows through a durable reservation', async () => {
    const { h, tree, chat, project, prepare } = await setup();
    prepare();
    let canceled = false;
    await expect(
        removeWorktree(
            h.store,
            h.config,
            project,
            {
                folderId: chat.workspace!.folderId,
                path: tree,
                chatDisposition: 'archive',
                expectedChatIds: [chat.id],
            },
            h.daemon.services.attachments,
            {
                beforeChatDisposition: () => {
                    canceled = true;
                },
            }
        )
    ).rejects.toThrow('unfinished removal');
    expect(canceled).toBe(false);
    expect(existsSync(tree)).toBe(true);
});

test('queued revoke refuses before any effect, including across journal instances', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    const entered = latch();
    const release = latch();
    const held = exclusive(h.store, pathKey(tree), undefined, async () => {
        entered.release();
        await release.wait();
    });
    await entered.wait();
    let allowed = true;
    const execution = journal.execute(record, async () => {
        if (!allowed) throw new Error('Queued grant revoked');
    });
    await expect(
        new NativeWorktreeRemovalJournal(h.daemon.services).execute(record, async () => undefined)
    ).rejects.toThrow('already running');
    allowed = false;
    release.release();
    await held;
    expect((await execution).phase).toBe('refused');
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(existsSync(tree)).toBe(true);
});

test('sync admission validator runs again immediately before Git after asynchronous validation', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    let validations = 0;
    const outcome = await journal.execute(prepare(), async () => () => {
        if (++validations === 3) throw new Error('Changed before first Git effect');
    });
    expect(validations).toBe(3);
    expect(outcome.phase).toBe('refused');
    expect(outcome.error).toBe('Changed before first Git effect');
    expect(existsSync(tree)).toBe(true);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
});

test('positive tree removal survives disposition rollback without replaying or inferring success', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    h.store.beforeCommit = events => {
        if (events.length) throw new Error('Injected local disposition rollback');
    };
    const outcome = await journal.execute(record, async () => undefined);
    h.store.beforeCommit = () => undefined;
    expect(outcome.phase).toBe('tree-removed');
    expect(outcome.error).toBe('Injected local disposition rollback');
    expect(existsSync(tree)).toBe(false);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(
        (
            await journal.execute(record, async () => {
                throw new Error('Must not readmit');
            })
        ).phase
    ).toBe('tree-removed');
    expect(() => assertChatAvailable(h.store, chat.id)).toThrow('being removed');
});

test('external directory disappearance never becomes explicit chat disposition', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    rmSync(tree, { recursive: true });
    expect((await journal.execute(record, async () => undefined)).phase).toBe('refused');
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
});

test('durable reservation blocks project structure changes without in-memory reservations or surviving chats', async () => {
    const { h, project, chat, prepare } = await setup();
    const record = prepare();
    expect(() => assertProjectChatsAvailable(h.store, project.id)).toThrow('being removed');
    const deleted = h.send('project.delete', { projectId: project.id });
    expect(deleted.ok).toBe(false);
    if (!deleted.ok) expect(deleted.error.code).toBe('conflict');
    h.store.db
        .query("UPDATE worktree_removal_journal SET phase = 'local-disposed' WHERE operation_id = ?")
        .run(record.operationId);
    h.store.db.query('DELETE FROM chats WHERE id = ?').run(chat.id);
    expect(() => assertProjectChatsAvailable(h.store, project.id)).toThrow('being removed');
});
