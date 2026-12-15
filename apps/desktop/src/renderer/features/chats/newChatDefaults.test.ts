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
    it('defaults to Autopilot off and keeps explicitly selected On', () => {
        const storage = memoryStorage();
        const first = new NewChatDefaults(storage);
        expect(first.mode).toBe('default');
        first.setMode('autopilot');
        expect(new NewChatDefaults(storage).mode).toBe('autopilot');
    });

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

    it('persists autopilotLevel and migrates legacy autopilot mode', () => {
        const storage = memoryStorage();
        const defaults = new NewChatDefaults(storage);

        defaults.setAutopilotLevel('full');
        expect([new NewChatDefaults(storage).autopilotLevel, new NewChatDefaults(storage).mode]).toEqual([
            'full',
            'autopilot',
        ]);

        defaults.setAutopilotLevel('custom');
        expect([new NewChatDefaults(storage).autopilotLevel, new NewChatDefaults(storage).mode]).toEqual([
            'custom',
            'autopilot',
        ]);

        defaults.setAutopilotLevel(undefined);
        expect([new NewChatDefaults(storage).autopilotLevel, new NewChatDefaults(storage).mode]).toEqual([
            undefined,
            undefined,
        ]);

        const legacy = memoryStorage();
        legacy.setItem('clowdy:new-chat-mode', JSON.stringify('autopilot'));
        expect([new NewChatDefaults(legacy).autopilotLevel, new NewChatDefaults(legacy).mode]).toEqual([
            'safe',
            'autopilot',
        ]);
    });
});
