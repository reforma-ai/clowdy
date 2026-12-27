import { describe, expect, it } from 'vitest';

import { splitWaitingEntries } from './activitySections';

import type { ActivityEntry } from '../stores/ActivityStore';

const entry = (id: string, depth: number, fields: Partial<ActivityEntry> = {}): ActivityEntry => ({
    id,
    chatId: id,
    title: id,
    kind: 'chat',
    depth,
    ...fields,
});
const shape = (entries: ActivityEntry[]) => entries.map(({ id, depth }) => [id, depth]);

describe('splitWaitingEntries', () => {
    it('moves the work inside a waiting chat up to its place', () => {
        const { waiting, rest } = splitWaitingEntries([
            entry('asks', 0, { attention: true }),
            entry('thread', 1),
            entry('nested', 2),
            entry('next', 0),
        ]);
        expect(shape(waiting)).toEqual([['asks', 0]]);
        expect(shape(rest)).toEqual([
            ['thread', 0],
            ['nested', 1],
            ['next', 0],
        ]);
    });

    it('keeps a context parent only while something else is inside it', () => {
        const { waiting, rest } = splitWaitingEntries([
            entry('busy', 0, { context: true }),
            entry('question', 1, { attention: true }),
            entry('work', 1),
            entry('quiet', 0, { context: true }),
            entry('inner', 1, { context: true }),
            entry('deep', 2, { attention: true }),
            entry('other', 0),
        ]);
        expect(shape(waiting)).toEqual([
            ['question', 0],
            ['deep', 0],
        ]);
        expect(shape(rest)).toEqual([
            ['busy', 0],
            ['work', 1],
            ['other', 0],
        ]);
    });
});
