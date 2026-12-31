import { describe, expect, it, vi } from 'vitest';

import { affectedChats, readWorktree, removalConsequence, runWorktreeRemoval } from './worktreeActions';

import type { Chat } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

function chat(id: string, extra: Partial<Chat> = {}): Chat {
    return {
        id,
        projectId: 'p',
        title: id,
        mode: 'autopilot',
        createdAt: 1,
        updatedAt: 1,
        ...extra,
    };
}

function threads(count: number, parentChatId: string): Chat[] {
    return Array.from({ length: count }, (_, index) => chat(`${parentChatId}-${index}`, { parentChatId }));
}

describe('removalConsequence', () => {
    const settled = [chat('a'), chat('b'), ...threads(24, 'a'), chat('gone', { archivedAt: 1 })];

    it.each([
        ['archive', '2 chats and 24 threads will be archived, including 11 in other worktrees'],
        ['delete', '3 chats and 24 threads will be permanently deleted'],
    ] as const)('uses the settled %s line', (disposition, line) => {
        expect(removalConsequence(settled, disposition, 11)).toBe(line);
    });
});

describe('affectedChats', () => {
    it('keeps an archived outside thread in the drift count and out of the archive line', () => {
        const result = affectedChats(
            {
                path: '/wt',
                chats: [
                    { id: 'root', title: 'Root', archived: false },
                    { id: 'linked', title: 'Linked', archived: false },
                ],
            },
            {
                chats: [
                    chat('root'),
                    chat('linked', { parentChatId: 'root' }),
                    chat('outside', { parentChatId: 'root' }),
                    chat('archived-outside', { parentChatId: 'root', archivedAt: 4 }),
                ],
                runs: [],
            },
            'fld'
        );

        expect({
            outside: result.outside,
            outsideUnarchived: result.outsideUnarchived,
            archive: removalConsequence(result.affected, 'archive', result.outsideUnarchived),
            delete: removalConsequence(result.affected, 'delete', result.outsideUnarchived),
        }).toEqual({
            outside: 2,
            outsideUnarchived: 1,
            archive: '1 chat and 2 threads will be archived, including 1 in another worktree',
            delete: '1 chat and 3 threads will be permanently deleted',
        });
    });

    it('excludes idle side chats from affectedChats while keeping an active side chat as a blocker', () => {
        const workspace = { id: 'wks_1', folderId: 'fld', path: '/wt', managed: true, ready: true };
        const side = chat('side', { title: 'Quick ask', sideChat: true, workspace, orchestratorRunId: 'run_side' });
        const main = chat('main', { title: 'Main', workspace, archivedAt: 1 });

        const idle = affectedChats(
            { path: '/wt', workspaceId: 'wks_1', chats: [{ id: 'main', title: 'Main', archived: true }] },
            {
                chats: [main, side],
                runs: [
                    {
                        id: 'run_side',
                        rootRunId: 'run_side',
                        projectId: 'p',
                        chatId: 'side',
                        role: 'orchestrator',
                        name: 'Orchestrator',
                        summary: '',
                        engine: 'codex',
                        status: 'succeeded',
                        createdAt: 1,
                    },
                ],
            },
            'fld'
        );
        expect([...idle.ids]).toEqual(['main']);
        expect(idle.blocker).toBeUndefined();

        const active = affectedChats(
            { path: '/wt', workspaceId: 'wks_1', chats: [{ id: 'main', title: 'Main', archived: true }] },
            {
                chats: [main, side],
                runs: [
                    {
                        id: 'run_side',
                        rootRunId: 'run_side',
                        projectId: 'p',
                        chatId: 'side',
                        role: 'orchestrator',
                        name: 'Orchestrator',
                        summary: '',
                        engine: 'codex',
                        status: 'running',
                        createdAt: 1,
                    },
                ],
            },
            'fld'
        );
        expect([...active.ids]).toEqual(['main']);
        expect(active.blocker).toContain('Quick ask');
    });
});

describe('the device of a removal', () => {
    it('reads and removes on the device whose list is shown, not on the one that owns the Space ID', async () => {
        const row = {
            path: '/wt',
            head: '',
            main: false,
            missing: false,
            changes: 0,
            submodules: false,
            managed: true,
            chats: [],
        };
        const transport = (rows: object[]) => ({
            getProjectWorktrees: vi.fn(async () => [{ folderId: 'fld', worktrees: rows }]),
            getProjectSnapshot: vi.fn(async () => ({ chats: [], runs: [] })),
        });
        const owner = transport([]);
        const shown = transport([row]);
        const command = vi.fn(async () => ({ ok: true, requestId: 'r', data: {} }));
        const root = {
            command,
            transportFor: ({ daemonId }: { daemonId?: string }) => (daemonId === 'other' ? shown : owner),
        } as unknown as RootStore;

        const read = await readWorktree({ root, projectId: 'p', daemonId: 'other', folderId: 'fld', path: '/wt' });
        const removal = { type: 'workspace.remove', projectId: 'p', folderId: 'fld', path: '/wt' } as const;
        await runWorktreeRemoval(root, removal, 'other');

        expect(read.worktree).toBe(row);
        expect(owner.getProjectWorktrees).not.toHaveBeenCalled();
        expect(command).toHaveBeenCalledWith(removal, 'other');
    });
});
