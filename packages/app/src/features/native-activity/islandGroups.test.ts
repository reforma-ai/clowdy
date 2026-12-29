// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { islandGroups } from './islandGroups';

import type { ActivityEntry } from '../../stores/ActivityStore';
import type { RootStore } from '../../stores/RootStore';

const chat = (id: string, fields: Partial<ActivityEntry> = {}): ActivityEntry => ({
    id,
    chatId: id,
    title: id,
    kind: 'chat',
    ...fields,
});
const running = { status: 'running' };

function rootWith(spaces: Record<string, ActivityEntry[]>, runs: Record<string, object> = {}, icon?: string) {
    const projects = Object.keys(spaces).map(id => ({ id, name: `Space ${id}` }));
    return {
        activityProjects: projects,
        sharedSpaces: [],
        projectIcons: { src: () => icon },
        activity: {
            runs: new Map(Object.entries(runs)),
            spaces: projects.map(({ id }) => ({ projectId: id, entries: spaces[id] })),
        },
    } as unknown as RootStore;
}
const shape = (root: RootStore) =>
    islandGroups(root).map(group => [group.title, group.entries.map(entry => entry.id)] as const);

describe('islandGroups', () => {
    it('puts what waits for the user first, out of its Space and with the name of it', () => {
        const root = rootWith({ one: [chat('works'), chat('asks', { attention: true })] }, { works: running });
        expect(shape(root)).toEqual([
            ['Need your attention', ['asks']],
            ['Space one', ['works']],
        ]);
        const [waiting, space] = islandGroups(root);
        expect(waiting).toMatchObject({ waiting: true, entries: [{ space: 'Space one', tone: 'accent' }] });
        expect(waiting.icon).toBeUndefined();
        expect(space).toMatchObject({ waiting: false, icon: { hue: expect.any(Number) } });
        expect(space.entries[0]).toMatchObject({ tone: 'success', live: true });
        expect(space.entries[0].space).toBeUndefined();
    });

    it('keeps the Spaces in their order and skips one that has no room for its heading', () => {
        const root = rootWith({
            one: [chat('works')],
            two: [chat('reads', { unread: true })],
            three: [chat('asks', { attention: true })],
        });
        expect(shape(root)).toEqual([
            ['Need your attention', ['asks']],
            ['Space two', ['reads']],
        ]);
        root.activity.spaces.pop();
        expect(shape(root)).toEqual([
            ['Space one', ['works']],
            ['Space two', ['reads']],
        ]);
    });

    it('drops the countdown when a question still needs attention after its timer is cleared', () => {
        const autoAnswer = { from: 1_000, at: 61_000 };
        const root = rootWith(
            { one: [chat('asks', { attention: true })] },
            { asks: { status: 'waiting_user', autoAnswer } }
        );

        expect(islandGroups(root)[0].entries[0]).toMatchObject({ tone: 'accent', autoAnswer });

        delete root.activity.runs.get('asks')!.autoAnswer;
        const entry = islandGroups(root)[0].entries[0];
        expect(entry.tone).toBe('accent');
        expect(entry.autoAnswer).toBeUndefined();
    });

    it('leaves out drafts, and the rows that matter least when the island is full', () => {
        const root = rootWith(
            {
                one: [
                    chat('draft', { draft: true, draftOnly: true }),
                    ...['a', 'b', 'c', 'd', 'e', 'f'].map(id => chat(id)),
                    chat('unread', { unread: true }),
                ],
                two: [chat('asks', { attention: true })],
            },
            { a: running }
        );
        expect(shape(root)).toEqual([
            ['Need your attention', ['asks']],
            ['Space one', ['a', 'b', 'unread']],
        ]);
    });

    it('indents a row under its parent only while the parent is shown', () => {
        const root = rootWith({
            one: [
                chat('parent', { context: true }),
                chat('inside', { depth: 1, unread: true }),
                ...['a', 'b', 'c', 'd'].map(id => chat(id, { unread: true })),
            ],
        });
        const [group] = islandGroups(root);
        expect(group.entries.map(entry => [entry.id, entry.depth])).toEqual([
            ['inside', 0],
            ['a', 0],
            ['b', 0],
            ['c', 0],
            ['d', 0],
        ]);
    });

    it('stays under the size ActivityKit takes and never cuts an emoji in half', () => {
        const long = 'Ж'.repeat(62) + '🚀'.repeat(40);
        const spaces = Object.fromEntries(
            ['one', 'two', 'three'].map(id => [id, [1, 2, 3].map(n => chat(`${id}-${n}`.repeat(20), { title: long }))])
        );
        const groups = islandGroups(rootWith(spaces));
        const json = JSON.stringify(groups);
        expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(3000);
        expect(groups[0].entries[0].title).toBe(`${'Ж'.repeat(62)}🚀…`);
        expect(json).not.toMatch(/\\ud[89a-f]/i);
    });

    it('sends the picture of a Space, and never on the waiting group', () => {
        const picture = 'data:image/png;base64,AAAA';
        const root = rootWith({ one: [chat('works'), chat('asks', { attention: true })] }, {}, picture);
        expect(islandGroups(root).map(group => group.iconDataUrl)).toEqual([undefined, picture]);
    });
});
