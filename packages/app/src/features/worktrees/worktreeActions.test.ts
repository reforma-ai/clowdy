import { describe, expect, it } from 'vitest';

import { affectedChats, removalConsequence } from './worktreeActions';

import type { Chat } from '@clowdy/protocol';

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
});
