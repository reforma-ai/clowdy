import { afterAll, afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { workerStoreFor } from '../src/backend/client';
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
import {
    NativeWorktreeRemovalJournal,
    previewWorktreeRemoval,
    worktreeRemovalContentPin,
    worktreeRemovalOriginPin,
    worktreeRemovalSnapshot,
} from '../src/domain/worktreeRemovalJournal';
import { cleanTempDirs, git, latch, makeRepo, startHarness, tempDir } from './helpers';

import type { Chat, Project } from '@clowdy/protocol';
import type { NativeWorktreeRemovalOptions } from '../src/domain/worktreeRemovalJournal';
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
    const prepare = (
        id = 'operation',
        disposition: 'archive' | 'delete' = 'archive',
        options?: NativeWorktreeRemovalOptions
    ) =>
        journal.prepare(
            id,
            'fingerprint',
            project.id,
            chat.workspace!.id,
            worktreeRemovalSnapshot(h.store, project.id, chat.workspace!.id).localChatIds,
            disposition,
            options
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

for (const disposition of ['archive', 'delete'] as const) {
    test(`positive tree-removed ${disposition} recovers metadata atomically without touching a replacement directory`, async () => {
        const { h, repo, tree, chat, journal, prepare } = await setup();
        const child = h.store.tx(() =>
            createChat(h.store, {
                projectId: chat.projectId,
                parentChatId: chat.id,
                title: 'Recovery descendant',
            })
        );
        const record = prepare('recovery', disposition);
        h.store.beforeCommit = events => {
            if (events.length) throw new Error('Disposition transaction interrupted');
        };
        expect((await journal.execute(record, async () => undefined)).phase).toBe('tree-removed');
        h.store.beforeCommit = () => undefined;
        expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
        expect(getChat(h.store.db, child.id)).toBeDefined();
        mkdirSync(tree);
        writeFileSync(join(tree, 'replacement.txt'), 'Do not remove replacement\n');
        const restarted = new NativeWorktreeRemovalJournal(h.daemon.services);
        let admissions = 0;
        expect(
            (
                await restarted.execute(record, async () => {
                    admissions++;
                })
            ).phase
        ).toBe('completed');
        expect(admissions).toBe(1);
        expect(readFileSync(join(tree, 'replacement.txt'), 'utf8')).toBe('Do not remove replacement\n');
        expect(git(repo, 'rev-parse', 'feature')).toBeTruthy();
        if (disposition === 'archive') {
            expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();
            expect(getChat(h.store.db, child.id)?.archivedAt).toBeDefined();
        } else {
            expect(getChat(h.store.db, chat.id)).toBeUndefined();
            expect(getChat(h.store.db, child.id)).toBeUndefined();
        }
        expect(
            (
                await restarted.execute(record, async () => {
                    throw new Error('Must not replay');
                })
            ).phase
        ).toBe('completed');
    });
}

test('metadata recovery rechecks exact pinned records, revocation and native idle safeguards', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    h.store.beforeCommit = events => {
        if (events.length) throw new Error('Interrupted');
    };
    expect((await journal.execute(record, async () => undefined)).phase).toBe('tree-removed');
    h.store.beforeCommit = () => undefined;
    const revoked = await journal.execute(record, async () => {
        throw new Error('Revoked during recovery');
    });
    expect(revoked.phase).toBe('tree-removed');
    expect(revoked.error).toBe('Revoked during recovery');
    h.store.assertIdleSessionsStopped = () => {
        throw new Error('Retained session');
    };
    expect((await journal.execute(record, async () => undefined)).error).toBe('Retained session');
    h.store.assertIdleSessionsStopped = () => undefined;
    h.store.db.query("UPDATE workspaces SET branch = 'changed' WHERE id = ?").run(chat.workspace!.id);
    const changed = await journal.execute(record, async () => {
        throw new Error('Must not reach admission');
    });
    expect(changed.phase).toBe('tree-removed');
    expect(changed.error).toBe('The pinned worktree records or affected chats changed');
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(existsSync(tree)).toBe(false);
});

test('legacy positive journal without a native record pin stays reserved instead of guessing', async () => {
    const { h, chat, journal, prepare } = await setup();
    const record = prepare();
    h.store.db
        .query(
            "UPDATE worktree_removal_journal SET phase = 'tree-removed', native_snapshot = NULL WHERE operation_id = ?"
        )
        .run(record.operationId);
    const outcome = await journal.execute(record, async () => {
        throw new Error('Must not readmit legacy state');
    });
    expect(outcome.phase).toBe('tree-removed');
    expect(outcome.error).toBe('This journal lacks the native record pin needed for safe recovery');
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(() => assertChatAvailable(h.store, chat.id)).toThrow('being removed');
});

test('explicit clean preview allows unmerged shared trees with branch retained and refuses dirty or missing trees', async () => {
    const { h, tree, chat, project } = await setup();
    const { chat: second } = (await h.okAsync('chat.create', {
        projectId: project.id,
        workspace: { mode: 'existing', path: tree },
    })) as { chat: Chat };
    writeFileSync(join(tree, 'unique.txt'), 'Unmerged work\n');
    git(tree, 'add', 'unique.txt');
    git(tree, 'commit', '-q', '-m', 'Keep branch commit');
    const preview = await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id);
    expect(preview.removable).toBe(true);
    expect(preview.snapshot.localChatIds).toEqual([chat.id, second.id].sort());
    writeFileSync(join(tree, 'dirty.txt'), 'Keep dirty file\n');
    expect((await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id)).removable).toBe(false);
    rmSync(tree, { recursive: true });
    expect((await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id)).removable).toBe(false);
});

test('explicit durable pre-tree evidence settles interrupted backend admission without Git or chat changes', async () => {
    const { h, tree, chat, journal, prepare } = await setup();
    const record = prepare();
    h.store.db
        .query("UPDATE worktree_removal_journal SET phase = 'admitted' WHERE operation_id = ?")
        .run(record.operationId);
    const outcome = await journal.execute(record, async () => {
        throw new Error('Must not readmit');
    });
    expect(outcome.phase).toBe('refused');
    expect(existsSync(tree)).toBe(true);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    const second = prepare('backend-admitted');
    expect(
        journal.refuseBeforeTreeRemoval(second, 'Backend admitted but native admission response was lost').phase
    ).toBe('refused');
    const ambiguous = prepare('ambiguous');
    h.store.db
        .query("UPDATE worktree_removal_journal SET phase = 'removing' WHERE operation_id = ?")
        .run(ambiguous.operationId);
    expect(() => journal.refuseBeforeTreeRemoval(ambiguous, 'Unsafe guess')).toThrow('may already have started');
    expect(journal.get(ambiguous.operationId)?.phase).toBe('removing');
});

async function confirmedOptions(h: Harness, project: Project, chat: Chat, discard = false, deleteBranch = false) {
    const preview = await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id, true);
    if (!preview.removable || !preview.confirmation) throw new Error('Expected extended native preview');
    return {
        expectedContentPin: preview.confirmation.contentPin,
        ...(discard && { discard: true as const }),
        ...(deleteBranch && { deleteBranch: true as const, expectedBranch: preview.confirmation.branch! }),
    };
}

test('confirmed dirty discard removes exact contents while retaining branch and another worktree', async () => {
    const { h, repo, tree, project, chat, journal, prepare } = await setup();
    writeFileSync(join(tree, 'dirty.txt'), 'Explicitly confirmed discard\n');
    const otherTree = join(tempDir('removal-other-tree'), 'other');
    git(repo, 'worktree', 'add', '-q', '-b', 'other', otherTree);
    writeFileSync(join(otherTree, 'keep.txt'), 'Other tree stays\n');
    expect((await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id)).removable).toBe(false);
    const extended = await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id, true);
    expect(extended.removable && extended.confirmation?.dirty).toBe(true);
    const outcome = await journal.execute(
        prepare('discard', 'archive', await confirmedOptions(h, project, chat, true)),
        async () => undefined
    );
    expect(outcome.phase).toBe('completed');
    expect(outcome.branchOutcome).toBe('not-requested');
    expect(existsSync(tree)).toBe(false);
    expect(git(repo, 'rev-parse', 'feature')).toBeTruthy();
    expect(readFileSync(join(otherTree, 'keep.txt'), 'utf8')).toBe('Other tree stays\n');
});

test('same path and Git status with different bytes refuses destructive discard', async () => {
    const { h, tree, project, chat, journal, prepare } = await setup();
    writeFileSync(join(tree, 'dirty.txt'), 'First content\n');
    const options = await confirmedOptions(h, project, chat, true);
    const status = git(tree, 'status', '--porcelain');
    const record = prepare('stale-content', 'delete', options);
    writeFileSync(join(tree, 'dirty.txt'), 'Other content\n');
    expect(git(tree, 'status', '--porcelain')).toBe(status);
    const outcome = await journal.execute(record, async () => undefined);
    expect(outcome.phase).toBe('refused');
    expect(outcome.error).toBe('The worktree contents changed. Preview the removal again');
    expect(readFileSync(join(tree, 'dirty.txt'), 'utf8')).toBe('Other content\n');
    expect(getChat(h.store.db, chat.id)).toBeDefined();
});

test('ignored bytes, staged state and symlink targets are included without following links', async () => {
    const { tree } = await setup();
    writeFileSync(join(tree, '.gitignore'), 'ignored.txt\n');
    git(tree, 'add', '.gitignore');
    git(tree, 'commit', '-q', '-m', 'Ignore file');
    writeFileSync(join(tree, 'ignored.txt'), 'Ignored first\n');
    const first = await worktreeRemovalContentPin(tree);
    expect(git(tree, 'status', '--porcelain')).toBe('');
    writeFileSync(join(tree, 'ignored.txt'), 'Ignored other\n');
    expect(await worktreeRemovalContentPin(tree)).not.toBe(first);
    writeFileSync(join(tree, 'stage.txt'), 'Version A\n');
    git(tree, 'add', 'stage.txt');
    writeFileSync(join(tree, 'stage.txt'), 'Version B\n');
    const stagedA = await worktreeRemovalContentPin(tree);
    git(tree, 'add', 'stage.txt');
    expect(await worktreeRemovalContentPin(tree)).not.toBe(stagedA);
    if (process.platform !== 'win32') {
        const outside = join(tempDir('removal-external-link'), 'external');
        writeFileSync(outside, 'External bytes\n');
        symlinkSync(outside, join(tree, 'link'));
        const linked = await worktreeRemovalContentPin(tree);
        writeFileSync(outside, 'External changed, link untouched\n');
        expect(await worktreeRemovalContentPin(tree)).toBe(linked);
        rmSync(join(tree, 'link'));
        symlinkSync(`${outside}-other`, join(tree, 'link'));
        expect(await worktreeRemovalContentPin(tree)).not.toBe(linked);
    }
});

test('exact branch deletion uses native CAS and records a positive durable branch outcome', async () => {
    const { h, repo, tree, project, chat, journal, prepare } = await setup();
    const main = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(tree, 'commit.txt'), 'Keep unless confirmed\n');
    git(tree, 'add', 'commit.txt');
    git(tree, 'commit', '-q', '-m', 'Unmerged feature');
    const options = await confirmedOptions(h, project, chat, false, true);
    expect(options.expectedBranch!.name).toBe('feature');
    expect(options.expectedBranch!.commit).toBe(git(tree, 'rev-parse', 'HEAD'));
    const outcome = await journal.execute(prepare('branch', 'delete', options), async () => undefined);
    expect(outcome.phase).toBe('completed');
    expect(outcome.branchOutcome).toBe('deleted');
    expect(git(repo, 'branch', '--list', 'feature')).toBe('');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(main);
    expect(getChat(h.store.db, chat.id)).toBeUndefined();
    expect(
        (
            await journal.execute(outcome, async () => {
                throw new Error('Must not replay');
            })
        ).branchOutcome
    ).toBe('deleted');
});

test('branch occupied after native disposition reports retained failure with truthful tree and chat completion', async () => {
    const { h, repo, tree, project, chat, journal, prepare } = await setup();
    const options = await confirmedOptions(h, project, chat, false, true);
    const replacement = join(tempDir('branch-occupied-after-removal'), 'replacement');
    h.store.beforeCommit = events => {
        if (events.some(event => event.data.type === 'chat.upserted'))
            h.store.afterCommit(() => {
                git(repo, 'worktree', 'add', '-q', replacement, 'feature');
            });
    };
    const outcome = await journal.execute(prepare('branch-occupied', 'archive', options), async () => undefined);
    h.store.beforeCommit = () => undefined;
    expect(outcome.phase).toBe('completed');
    expect(outcome.branchOutcome).toBe('failed');
    expect(outcome.error).toContain('branch may be checked out');
    expect(existsSync(tree)).toBe(false);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();
    expect(git(replacement, 'branch', '--show-current')).toBe('feature');
});

test('ambiguous branch command failure stays non-replayable after tree and disposition completion', async () => {
    const { h, repo, tree, project, chat, journal, prepare } = await setup();
    const options = await confirmedOptions(h, project, chat, false, true);
    const hooks = join(tempDir('removal-branch-hook'), 'hooks');
    mkdirSync(hooks);
    const hook = join(hooks, 'reference-transaction');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    git(repo, 'config', 'core.hooksPath', hooks);
    const outcome = await journal.execute(prepare('branch-unknown', 'archive', options), async () => undefined);
    expect(outcome.phase).toBe('local-disposed');
    expect(outcome.branchOutcome).toBe('uncertain');
    expect(outcome.error).toBeDefined();
    expect(existsSync(tree)).toBe(false);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();
    git(repo, 'config', '--unset', 'core.hooksPath');
    expect(
        (
            await journal.execute(outcome, async () => {
                throw new Error('Must not replay');
            })
        ).branchOutcome
    ).toBe('uncertain');
    expect(git(repo, 'rev-parse', 'feature')).toBe(options.expectedBranch!.commit);
});

test('metadata-only recovery of requested branch deletion keeps branch without rerunning effects', async () => {
    const { h, repo, project, chat, journal, prepare } = await setup();
    const options = await confirmedOptions(h, project, chat, false, true);
    const record = prepare('interrupted-before-branch', 'archive', options);
    h.store.beforeCommit = events => {
        if (events.length) throw new Error('Interrupted disposition');
    };
    expect((await journal.execute(record, async () => undefined)).phase).toBe('tree-removed');
    h.store.beforeCommit = () => undefined;
    const recovery = await journal.execute(record, async () => undefined);
    expect(recovery.phase).toBe('completed');
    expect(recovery.branchOutcome).toBe('not-attempted');
    expect(recovery.error).toContain('not attempted during recovery');
    expect(git(repo, 'rev-parse', 'feature')).toBe(options.expectedBranch!.commit);
});

test('stale branch tip confirmation refuses before tree removal', async () => {
    const { h, tree, project, chat, journal, prepare } = await setup();
    const options = await confirmedOptions(h, project, chat, false, true);
    const stale = { ...options, expectedBranch: { name: options.expectedBranch!.name, commit: '0'.repeat(40) } };
    const outcome = await journal.execute(prepare('stale-branch', 'archive', stale), async () => undefined);
    expect(outcome.phase).toBe('refused');
    expect(existsSync(tree)).toBe(true);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeUndefined();
    expect(outcome.branchOutcome).toBe('pending');
});

test('persisted deleting marker becomes uncertain without deleting a recreated branch', async () => {
    const { h, repo, project, chat, journal, prepare } = await setup();
    const options = await confirmedOptions(h, project, chat, false, true);
    const record = prepare('crashed-branch', 'delete', options);
    expect((await journal.execute(record, async () => undefined)).branchOutcome).toBe('deleted');
    git(repo, 'branch', 'feature', options.expectedBranch!.commit);
    h.store.db
        .query(
            "UPDATE worktree_removal_journal SET phase = 'local-disposed', branch_outcome = 'deleting' WHERE operation_id = ?"
        )
        .run(record.operationId);
    const interrupted = await new NativeWorktreeRemovalJournal(h.daemon.services).execute(record, async () => {
        throw new Error('No repeated admission');
    });
    expect(interrupted.phase).toBe('local-disposed');
    expect(interrupted.branchOutcome).toBe('uncertain');
    expect(git(repo, 'rev-parse', 'feature')).toBe(options.expectedBranch!.commit);
});

async function setupOrigin() {
    const fixture = await setup();
    const { h, repo, tree, project, chat } = fixture;
    const bare = join(tempDir('removal-bare-origin'), 'origin.git');
    git(repo, 'init', '--bare', '-q', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    git(tree, 'push', '-q', '-u', 'origin', 'feature');
    const preview = await previewWorktreeRemoval(h.store, project.id, chat.workspace!.id, true);
    if (!preview.removable || !preview.confirmation?.origin) throw new Error('Expected exact origin preview');
    const options = {
        expectedContentPin: preview.confirmation.contentPin,
        deleteBranch: true as const,
        expectedBranch: preview.confirmation.branch!,
        expectedOrigin: preview.confirmation.origin,
    };
    const executeOrigin = (pin: typeof options.expectedOrigin, beforeEffect: () => void) =>
        h.daemon.services.gitSwitch.deleteConfirmedOriginBranch(
            project,
            { folder: project.folders[0], path: repo },
            pin,
            beforeEffect
        );
    return { ...fixture, bare, options, executeOrigin };
}

test('native local origin opt-in deletes only the exact leased origin branch after local removal', async () => {
    const { h, repo, tree, chat, project, bare, options } = await setupOrigin();
    const result = await h.okAsync('workspace.remove', {
        projectId: project.id,
        folderId: chat.workspace!.folderId,
        path: tree,
        chatDisposition: 'archive',
        expectedChatIds: [chat.id],
        ...options,
    });
    expect(result.phase).toBe('completed');
    expect(result.branchOutcome).toBe('deleted');
    expect(result.originOutcome).toBe('deleted');
    expect(result.originDeleted).toBe(true);
    expect(git(bare, 'branch', '--list', 'feature')).toBe('');
    expect(git(bare, 'branch', '--list', 'main')).toBeTruthy();
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(existsSync(tree)).toBe(false);
});

test('changed remote tip fails the lease without deleting it or falling back to an unpinned push', async () => {
    const { h, repo, tree, chat, bare, options, journal, prepare, executeOrigin } = await setupOrigin();
    writeFileSync(join(repo, 'advance.txt'), 'Remote moved independently\n');
    git(repo, 'add', 'advance.txt');
    git(repo, 'commit', '-q', '-m', 'Advance remote');
    const advanced = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', 'origin', 'main');
    git(bare, 'update-ref', 'refs/heads/feature', advanced, options.expectedOrigin.commit);
    const outcome = await journal.execute(
        prepare('changed-origin', 'archive', options),
        async () => undefined,
        executeOrigin
    );
    expect(outcome.phase).toBe('local-disposed');
    expect(outcome.branchOutcome).toBe('deleted');
    expect(outcome.originOutcome).toBe('uncertain');
    expect(outcome.error).toBeDefined();
    expect(git(bare, 'rev-parse', 'refs/heads/feature')).toBe(advanced);
    expect(existsSync(tree)).toBe(false);
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();
    expect(
        (
            await journal.execute(
                outcome,
                async () => {
                    throw new Error('No replay');
                },
                executeOrigin
            )
        ).originOutcome
    ).toBe('uncertain');
    expect(git(bare, 'rev-parse', 'refs/heads/feature')).toBe(advanced);
});

test('origin authority refusal preserves a truthful local completion and never invokes native fallback', async () => {
    const { bare, options, journal, prepare } = await setupOrigin();
    const record = prepare('origin-refused', 'delete', options);
    const outcome = await journal.execute(
        record,
        async () => undefined,
        async () => {
            throw new Error('Backend actor is no longer authorized');
        }
    );
    expect(outcome.phase).toBe('completed');
    expect(outcome.branchOutcome).toBe('deleted');
    expect(outcome.originOutcome).toBe('failed');
    expect(outcome.error).toBe('Backend actor is no longer authorized');
    expect(git(bare, 'rev-parse', 'refs/heads/feature')).toBe(options.expectedOrigin.commit);
});

test('origin push crash marker never retries against a recreated origin branch', async () => {
    const { h, bare, options, journal, prepare, executeOrigin } = await setupOrigin();
    const record = prepare('origin-crash', 'archive', options);
    expect((await journal.execute(record, async () => undefined, executeOrigin)).originOutcome).toBe('deleted');
    git(bare, 'update-ref', 'refs/heads/feature', options.expectedOrigin.commit);
    h.store.db
        .query(
            "UPDATE worktree_removal_journal SET phase='local-disposed', origin_outcome='deleting' WHERE operation_id=?"
        )
        .run(record.operationId);
    const recovered = await new NativeWorktreeRemovalJournal(h.daemon.services).execute(
        record,
        async () => {
            throw new Error('No repeated admission');
        },
        async () => {
            throw new Error('No push replay');
        }
    );
    expect(recovered.phase).toBe('local-disposed');
    expect(recovered.originOutcome).toBe('uncertain');
    expect(git(bare, 'rev-parse', 'refs/heads/feature')).toBe(options.expectedOrigin.commit);
});

test('native tidy origin opt-in retains archived chats and enforces merged worktree safeguards', async () => {
    const { h, tree, project, chat, bare, options } = await setupOrigin();
    h.ok('chat.setArchived', { chatId: chat.id, archived: true });
    const result = await h.okAsync('workspace.remove', {
        projectId: project.id,
        folderId: chat.workspace!.folderId,
        path: tree,
        tidy: true,
        ...options,
    });
    expect(result.phase).toBe('completed');
    expect(result.originOutcome).toBe('deleted');
    expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();
    expect(git(bare, 'branch', '--list', 'feature')).toBe('');
    expect(existsSync(tree)).toBe(false);
});

test('recorded zero-chat tidy composes with explicit origin confirmation without inventing a chat disposition', async () => {
    const { h, tree, project, chat, bare, options } = await setupOrigin();
    h.store.db.query('DELETE FROM chats WHERE id = ?').run(chat.id);
    const result = await h.okAsync('workspace.remove', {
        projectId: project.id,
        folderId: chat.workspace!.folderId,
        path: tree,
        tidy: true,
        ...options,
    });
    expect(result.phase).toBe('completed');
    expect(result.originOutcome).toBe('deleted');
    expect(existsSync(tree)).toBe(false);
    expect(git(bare, 'branch', '--list', 'feature')).toBe('');
});

test('missing origin executor leaves origin untouched without personal credential fallback', async () => {
    const { bare, options, journal, prepare } = await setupOrigin();
    const outcome = await journal.execute(prepare('origin-no-executor', 'archive', options), async () => undefined);
    expect(outcome.phase).toBe('completed');
    expect(outcome.originOutcome).toBe('not-attempted');
    expect(outcome.error).toContain('no authorized origin executor');
    expect(git(bare, 'rev-parse', 'refs/heads/feature')).toBe(options.expectedOrigin.commit);
});

test('native options HTTP accessor returns only finite confirmation metadata and enforces scope', async () => {
    const { h, project, chat, options } = await setupOrigin();
    const path = `/v1/projects/${project.id}/worktree-removal-options?folderId=${chat.workspace!.folderId}&workspaceId=${chat.workspace!.id}`;
    const response = await h.fetch(path);
    expect(response.status).toBe(200);
    const answer = (await response.json()) as {
        removable: boolean;
        chatIds: string[];
        confirmation: { contentPin: string; origin: unknown };
        snapshot?: unknown;
    };
    expect(answer.removable).toBe(true);
    expect(answer.confirmation.contentPin).toBe(options.expectedContentPin);
    expect(answer.confirmation.origin).toEqual(options.expectedOrigin);
    expect(answer.chatIds).toEqual([chat.id]);
    expect(answer.snapshot).toBeUndefined();
    expect((await h.fetch(`${path}&extra=1`)).status).toBe(400);
    expect((await h.fetch(`${path}&workspaceId=another`)).status).toBe(400);
    const worker = workerStoreFor(h.config.dataDir);
    worker.saveMembership({
        backendId: 'native-preview-test',
        machineId: 'machine',
        token: 'fixture',
        url: h.url,
        ca: null,
    });
    worker.link(project.id, 'native-preview-test', 'space');
    const linked = await h.fetch(path);
    expect(linked.status).toBe(200);
    expect(await linked.json()).toEqual(answer);
});

test('lost native command receipt reuses the durable intent before resolving or touching a replacement worktree', async () => {
    const { h, project, chat, tree, repo, bare, options } = await setupOrigin();
    const requestId = 'native-origin-lost-receipt';
    const fields = {
        requestId,
        projectId: project.id,
        folderId: chat.workspace!.folderId,
        path: tree,
        chatDisposition: 'delete',
        expectedChatIds: [chat.id],
        ...options,
    };
    const first = await h.okAsync('workspace.remove', fields);
    expect(first.phase).toBe('completed');
    h.store.db.query('DELETE FROM commands WHERE request_id = ?').run(requestId);
    mkdirSync(tree);
    writeFileSync(join(tree, 'replacement.txt'), 'Keep replacement directory\n');
    git(repo, 'branch', 'feature', options.expectedBranch.commit);
    git(bare, 'update-ref', 'refs/heads/feature', options.expectedOrigin.commit);
    const repeated = await h.okAsync('workspace.remove', fields);
    expect(repeated.operationId).toBe(`native-worktree:${requestId}`);
    expect(repeated).toEqual(first);
    expect(readFileSync(join(tree, 'replacement.txt'), 'utf8')).toBe('Keep replacement directory\n');
    expect(git(repo, 'rev-parse', 'feature')).toBe(options.expectedBranch.commit);
    expect(git(bare, 'rev-parse', 'feature')).toBe(options.expectedOrigin.commit);
    expect(
        (h.store.db.query('SELECT COUNT(*) AS total FROM worktree_removal_journal').get() as { total: number }).total
    ).toBe(1);
    const receipt = await h.fetch(
        `/v1/projects/${project.id}/worktree-removal-operations/${encodeURIComponent(first.operationId)}`
    );
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toMatchObject({
        phase: 'completed',
        branchOutcome: 'deleted',
        originOutcome: 'deleted',
        running: false,
        needsReconciliation: false,
    });
});

test('credential-bearing origin addresses are excluded from previews and durable confirmations', async () => {
    const { h, repo, tree, project, chat, options, journal } = await setupOrigin();
    const credentialUrl = 'https://fixture-token@example.invalid/org/repo.git';
    git(repo, 'remote', 'set-url', '--push', 'origin', credentialUrl);
    expect(await worktreeRemovalOriginPin(tree, 'feature')).toBeUndefined();
    expect(() =>
        journal.prepare('no-credential-import', 'fingerprint', project.id, chat.workspace!.id, [chat.id], 'archive', {
            ...options,
            expectedOrigin: { ...options.expectedOrigin, url: credentialUrl },
        })
    ).toThrow('exact confirmed');
    expect(journal.get('no-credential-import')).toBeUndefined();
});

test('tidy origin opt-in refuses an unmerged local tip before tree, branch or origin effects', async () => {
    const { h, tree, project, chat, bare, options } = await setupOrigin();
    h.ok('chat.setArchived', { chatId: chat.id, archived: true });
    writeFileSync(join(tree, 'unmerged.txt'), 'Unmerged must stay\n');
    git(tree, 'add', 'unmerged.txt');
    git(tree, 'commit', '-q', '-m', 'Unmerged change');
    const extended = await confirmedOptions(h, project, chat, false, true);
    const result = await h.okAsync('workspace.remove', {
        projectId: project.id,
        folderId: chat.workspace!.folderId,
        path: tree,
        tidy: true,
        ...extended,
        expectedOrigin: options.expectedOrigin,
    });
    expect(result.phase).toBe('refused');
    expect(result.error).toContain('not merged');
    expect(existsSync(tree)).toBe(true);
    expect(git(bare, 'rev-parse', 'feature')).toBe(options.expectedOrigin.commit);
    const preview = await h.fetch(
        `/v1/projects/${project.id}/worktree-removal-options?folderId=${chat.workspace!.folderId}&workspaceId=${chat.workspace!.id}&tidy=true`
    );
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
        removable: false,
        reason: 'The worktree is not merged into its base',
    });
});

test('shared origin queue wrapper rechecks native configured-base policy without invoking a network executor', async () => {
    const { h, repo, tree, project, options, bare } = await setupOrigin();
    git(repo, 'worktree', 'remove', tree);
    git(repo, 'branch', '-D', 'feature');
    let entered = false;
    await expect(
        h.daemon.services.gitSwitch.withConfirmedOriginBranch(
            project,
            { folder: project.folders[0], path: repo },
            options.expectedOrigin,
            async validate => {
                entered = true;
                h.ok('project.updateFolder', {
                    projectId: project.id,
                    folderId: project.folders[0].id,
                    settings: { baseBranch: 'feature' },
                });
                await validate();
                throw new Error('The protected origin branch must not reach a network executor');
            }
        )
    ).rejects.toThrow('base or default branch');
    expect(entered).toBe(true);
    expect(git(bare, 'rev-parse', 'feature')).toBe(options.expectedOrigin.commit);
});
