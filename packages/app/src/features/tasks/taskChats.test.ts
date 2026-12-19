import { describe, expect, it } from 'vitest';

import { taskChatRows } from './taskChats';

import type { Chat, Run } from '@clowdy/protocol';

function chat(id: string, rest: Partial<Chat> = {}): Chat {
    return { id, projectId: 'p', title: `Chat ${id}`, mode: 'autopilot', createdAt: 1, updatedAt: 1, ...rest };
}

function run(id: string, rest: Partial<Run> = {}): Run {
    return {
        id,
        projectId: 'p',
        rootRunId: id,
        role: 'orchestrator',
        name: `Orchestrator ${id}`,
        summary: '',
        status: 'succeeded',
        engine: 'claude',
        createdAt: 1,
        ...rest,
    };
}

const mapOf = (...chats: Chat[]) => new Map(chats.map(item => [item.id, item]));

/** What the section draws: the chat, how far in it sits and whether its agent works on the task. */
const shape = (rows: ReturnType<typeof taskChatRows>) =>
    rows.map(
        ({ chat: { id }, depth, run: assigned }) => `${'  '.repeat(depth)}${id}${assigned ? ` (${assigned.id})` : ''}`
    );

describe('taskChatRows', () => {
    it('draws the thread that did the work below the chat that made the task', () => {
        const parent = chat('made', { createdAt: 1 });
        const thread = chat('did', { parentChatId: 'made', orchestratorRunId: 'r-did', createdAt: 2 });
        const work = run('r-did', { chatId: 'did' });

        // The links list the newest first; the section reads oldest first, whatever order it is given.
        expect(shape(taskChatRows([thread, parent], [work], mapOf(parent, thread)))).toEqual(['made', '  did (r-did)']);
    });

    it('nests a thread below the nearest chat on the task, skipping one that is not', () => {
        const top = chat('top', { createdAt: 1 });
        const middle = chat('middle', { parentChatId: 'top', createdAt: 2 });
        const leaf = chat('leaf', { parentChatId: 'middle', orchestratorRunId: 'r-leaf', createdAt: 3 });

        expect(shape(taskChatRows([top, leaf], [run('r-leaf')], mapOf(top, middle, leaf)))).toEqual([
            'top',
            '  leaf (r-leaf)',
        ]);
    });

    it('keeps a thread whose parent is not on the task at the top', () => {
        const parent = chat('parent', { createdAt: 1 });
        const thread = chat('thread', { parentChatId: 'parent', orchestratorRunId: 'r-thread', createdAt: 2 });

        expect(shape(taskChatRows([thread], [run('r-thread')], mapOf(parent, thread)))).toEqual(['thread (r-thread)']);
    });

    it('lists the chat of an assigned run that no link names, and keeps siblings oldest first', () => {
        const first = chat('first', { orchestratorRunId: 'r-first', createdAt: 5 });
        const second = chat('second', { orchestratorRunId: 'r-second', createdAt: 6 });

        expect(shape(taskChatRows([], [run('r-second'), run('r-first')], mapOf(second, first)))).toEqual([
            'first (r-first)',
            'second (r-second)',
        ]);
    });

    it('says nothing for a task no chat is on', () => {
        expect(taskChatRows([], [], new Map())).toEqual([]);
    });

    it('lists a parent cycle flat instead of losing the chats', () => {
        const a = chat('a', { parentChatId: 'b', createdAt: 1 });
        const b = chat('b', { parentChatId: 'a', createdAt: 2 });

        expect(shape(taskChatRows([a, b], [], mapOf(a, b)))).toEqual(['a', 'b']);
    });
});
