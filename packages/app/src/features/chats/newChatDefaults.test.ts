import { LAST_USED } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { fallbackNewChatWorkspace, NewChatDefaults, startingChoice } from './newChatDefaults';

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

describe('fallbackNewChatWorkspace', () => {
    it('falls back to New worktree unless Folder checkout is selected', () => {
        expect(fallbackNewChatWorkspace('last')).toEqual({ mode: 'new' });
        expect(fallbackNewChatWorkspace('current')).toEqual({ mode: 'new' });
        expect(fallbackNewChatWorkspace('new')).toEqual({ mode: 'new' });
        expect(fallbackNewChatWorkspace('main')).toBeNull();
    });
});

describe('NewChatDefaults', () => {
    it('defaults to Last used for new chat worktree and persists explicit choices', () => {
        const storage = memoryStorage();
        const defaults = new NewChatDefaults(storage);
        expect(defaults.worktree).toBe('last');

        defaults.setWorktree('current');
        expect(new NewChatDefaults(storage).worktree).toBe('current');

        defaults.setWorktree('last');
        expect(new NewChatDefaults(storage).worktree).toBe('last');
    });

    it('defaults to Copilot (safe) and keeps explicitly selected Manual', () => {
        const storage = memoryStorage();
        const first = new NewChatDefaults(storage);
        expect(first.mode).toBe('autopilot');
        expect(first.autopilotLevel).toBe('safe');
        first.setMode('default');
        expect(new NewChatDefaults(storage).mode).toBe('default');
        expect(new NewChatDefaults(storage).autopilotLevel).toBe('off');
    });

    it('keeps an explicit agent or Last used and balances by default', () => {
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

        first.setEngine(LAST_USED);
        first.setMode(undefined);

        expect(startingChoice(new NewChatDefaults(storage))).toEqual({});

        first.setEngine(undefined);
        expect(startingChoice(new NewChatDefaults(storage))).toEqual({ balanceProviders: true });
    });

    it('persists autopilotLevel and migrates legacy autopilot mode', () => {
        const storage = memoryStorage();
        const defaults = new NewChatDefaults(storage);

        defaults.setAutopilotLevel('full');
        expect([new NewChatDefaults(storage).autopilotLevel, new NewChatDefaults(storage).mode]).toEqual([
            'full',
            'autopilot',
        ]);

        defaults.setAutopilotLevel('off');
        expect([new NewChatDefaults(storage).autopilotLevel, new NewChatDefaults(storage).mode]).toEqual([
            'off',
            'default',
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
