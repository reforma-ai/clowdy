import { describe, expect, it } from 'vitest';

import { NewChatDefaults, startingChoice } from './newChatDefaults';

const memoryStorage = () => {
    const data: Record<string, string> = {};

    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => void (data[key] = value),
    };
};

describe('startingChoice', () => {
    it('uses the app-wide agent and mode', () => {
        expect(startingChoice({ engine: 'claude', mode: 'default' })).toEqual({
            engine: 'claude',
            mode: 'default',
        });
    });

    it('leaves Last used to the composer', () => {
        expect(startingChoice({})).toEqual({});
    });
});

describe('NewChatDefaults', () => {
    it("keeps the app's choice on this computer, and Last used clears it", () => {
        const storage = memoryStorage();
        const first = new NewChatDefaults(storage);

        first.setEngine('codex');
        first.setMode('default');
        first.setWorktree('new');

        expect([
            new NewChatDefaults(storage).engine,
            new NewChatDefaults(storage).mode,
            new NewChatDefaults(storage).worktree,
        ]).toEqual(['codex', 'default', 'new']);

        first.setEngine(undefined);
        first.setMode(undefined);

        expect([new NewChatDefaults(storage).engine, new NewChatDefaults(storage).mode]).toEqual([
            undefined,
            undefined,
        ]);
    });
});
