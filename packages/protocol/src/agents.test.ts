import { describe, expect, test } from 'vitest';

import {
    COMMIT_MESSAGE_SETTING_ID,
    chatTitleAgent,
    commitMessageAgent,
    followedPreset,
    writesCommitMessages,
} from './index';

import type { AgentInfo } from './index';

const codex = (patch: Partial<AgentInfo> = {}, value = true): AgentInfo => ({
    id: 'codex',
    name: 'Codex',
    gitTextPriority: 0,
    custom: false,
    enabled: true,
    status: 'ready',
    launch: 'codex',
    signIn: { status: 'signed-in', checkedAt: 1 },
    settings: [{ id: COMMIT_MESSAGE_SETTING_ID, label: 'Commit messages', value, default: false }],
    ...patch,
});

describe('commitMessageAgent', () => {
    test('chooses the provider configured in settings and prefers Codex for older profiles with both on', () => {
        const claude = codex({ id: 'claude', gitTextPriority: 1 });
        const configuredCodex = codex({ signIn: { status: 'signed-out', checkedAt: 1 } });

        expect(commitMessageAgent([claude, configuredCodex])).toBe(configuredCodex);
        expect(commitMessageAgent([claude, codex({}, false)])).toBe(claude);
        expect(commitMessageAgent([codex({ id: 'cursor', gitTextPriority: 2 }), codex({}, false)])?.id).toBe('cursor');
        expect(commitMessageAgent([codex({ id: 'other', gitTextPriority: 3 }), codex({}, false)])?.id).toBe('other');
        expect(commitMessageAgent([codex({ id: 'unsupported', gitTextPriority: undefined })])).toBeUndefined();
        expect(commitMessageAgent([codex({}, false)])).toBeUndefined();
        expect(commitMessageAgent([codex({ settings: undefined })])).toBeUndefined();
    });
});

describe('chatTitleAgent', () => {
    test('is the provider the daemon says is chosen, and none when the first words of the message are the choice', () => {
        const claude = codex({ id: 'claude', chatTitles: { selected: false } });
        const chosen = codex({ id: 'cursor', chatTitles: { selected: true } });

        expect(chatTitleAgent([claude, chosen, codex({ id: 'opencode' })])).toBe(chosen);
        expect(chatTitleAgent([claude, codex({ id: 'opencode' })])).toBeUndefined();
        expect(chatTitleAgent([])).toBeUndefined();
    });
});

describe('writesCommitMessages', () => {
    test('is a yes for a selected agent that is on, ready and signed in', () => {
        expect(writesCommitMessages(codex())).toBe(true);
    });

    test('is a no when no provider is selected or its sign-in is unconfirmed', () => {
        expect(writesCommitMessages(undefined)).toBe(false);
        expect(writesCommitMessages(codex({ signIn: { status: 'signed-out', checkedAt: 1 } }))).toBe(false);
        expect(writesCommitMessages(codex({ signIn: { status: 'unknown', checkedAt: 1 } }))).toBe(false);
        expect(writesCommitMessages(codex({ signIn: undefined }))).toBe(false);
    });

    test('is a no for an agent that is switched off or cannot start', () => {
        expect(writesCommitMessages(codex({ enabled: false }))).toBe(false);
        expect(writesCommitMessages(codex({ status: 'missing' }))).toBe(false);
        expect(writesCommitMessages(codex({ status: 'needs-runtime' }))).toBe(false);
    });
});

describe('followedPreset', () => {
    test('takes the global choice where the agent has it, and Full access where it has not', () => {
        expect(followedPreset(['ask', 'accept-edits', 'auto', 'full'], 'auto')).toBe('auto');
        expect(followedPreset(['ask', 'full'], 'ask')).toBe('ask');
        expect(followedPreset(['ask', 'full'], 'auto')).toBe('full');
        expect(followedPreset(['ask', 'accept-edits', 'auto', 'full'], 'accept-edits')).toBe('accept-edits');
        expect(followedPreset(['ask', 'auto', 'full'], 'accept-edits')).toBe('auto');
        expect(followedPreset(['ask', 'full'], 'accept-edits')).toBe('full');
        expect(followedPreset(['full'], 'ask')).toBe('full');
        // An agent with no Full access runs on the first preset it offers.
        expect(followedPreset(['accept-edits', 'auto'], 'full')).toBe('accept-edits');
    });
});
