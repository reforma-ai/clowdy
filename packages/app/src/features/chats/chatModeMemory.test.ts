import { defaultAutopilotPolicy } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    readAutopilotProfiles,
    readRememberedAutopilotPolicy,
    readRememberedMode,
    startingAutopilotPolicy,
    startingMode,
    writeAutopilotProfile,
    writeRememberedAutopilotPolicy,
    writeRememberedMode,
} from './chatModeMemory';

import type { KeyValueStorage } from '../../stores/storage';

const memory = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return {
        getItem: key => data[key] ?? null,
        setItem: (key, value) => {
            data[key] = value;
        },
    };
};

describe('chatModeMemory', () => {
    it('gives back the mode that was written', () => {
        const storage = memory();

        expect(readRememberedMode(storage)).toBeUndefined();

        writeRememberedMode('default', storage);
        expect(readRememberedMode(storage)).toBe('default');

        writeRememberedMode('autopilot', storage);
        expect(readRememberedMode(storage)).toBe('autopilot');
    });

    it('remembers nothing for what is stored but not a mode, or when storage throws', () => {
        const storage = memory();

        storage.setItem('clowdy:chat-mode', JSON.stringify('manual'));
        expect(readRememberedMode(storage)).toBeUndefined();

        storage.setItem('clowdy:chat-mode', '{not json');
        expect(readRememberedMode(storage)).toBeUndefined();

        expect(
            readRememberedMode({
                getItem: () => {
                    throw new Error('blocked');
                },
                setItem: () => {
                    throw new Error('blocked');
                },
            })
        ).toBeUndefined();
    });

    it('starts a chat in the mode its project asks for, else the last one picked, else Copilot (autopilot)', () => {
        expect(startingMode('default', 'autopilot')).toBe('default');
        expect(startingMode(undefined, 'default')).toBe('default');
        expect(startingMode(undefined, undefined)).toBe('autopilot');
    });

    it('persists and restores remembered AutopilotPolicy, migrates legacy custom entries, and derives starting policy precedence', () => {
        const storage = memory();
        const tweakedFull = {
            ...defaultAutopilotPolicy('full'),
            review: { code: true, visual: false },
        };

        expect(readRememberedAutopilotPolicy(storage)).toBeUndefined();
        writeRememberedAutopilotPolicy(tweakedFull, storage);
        expect(readRememberedAutopilotPolicy(storage)).toEqual(tweakedFull);
        expect(readRememberedMode(storage)).toBe('autopilot');

        storage.setItem('clowdy:autopilot-policy', JSON.stringify(JSON.stringify({ ...tweakedFull, level: 'custom' })));
        expect(readRememberedAutopilotPolicy(storage)?.level).toBe('full');

        storage.setItem(
            'clowdy:autopilot-policy',
            JSON.stringify({
                ...defaultAutopilotPolicy('off'),
                lastActiveLevel: 'custom',
                delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'push' },
            })
        );
        expect(readRememberedAutopilotPolicy(storage)).toMatchObject({
            level: 'off',
            lastActiveLevel: 'safe',
            delivery: { mode: 'keep' },
        });

        expect(startingAutopilotPolicy(undefined, 'off', tweakedFull)).toEqual(defaultAutopilotPolicy('off'));
        expect(startingAutopilotPolicy('default', undefined, tweakedFull)).toEqual(defaultAutopilotPolicy('off'));
        expect(startingAutopilotPolicy(undefined, undefined, tweakedFull)).toEqual(defaultAutopilotPolicy('full'));
        expect(startingAutopilotPolicy(undefined, undefined, tweakedFull, undefined, {})).toEqual(
            defaultAutopilotPolicy('full')
        );
        expect(startingAutopilotPolicy(undefined, undefined, undefined, 'default')).toEqual(
            defaultAutopilotPolicy('off')
        );
        expect(startingAutopilotPolicy(undefined, undefined, undefined, undefined)).toEqual(
            defaultAutopilotPolicy('safe')
        );

        const offPrefs = {
            permissions: 'full' as const,
            grill: false,
            grillTimeoutMinutes: 0,
            continueTasks: true,
            ciWake: 'failures' as const,
            tests: true,
            review: { code: true, visual: false },
            delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'merge-checkout' as const },
        };
        const safePrefs = {
            permissions: 'full' as const,
            grill: true,
            grillTimeoutMinutes: 10,
            continueTasks: false,
            ciWake: 'off' as const,
            tests: false,
            review: { code: true, visual: true },
            delivery: {
                mode: 'pr' as const,
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: false,
                    comments: 'bots' as const,
                    autoReply: true,
                    mergeWhenReady: true,
                },
            },
        };
        const fullPrefs = {
            permissions: 'full' as const,
            grill: false,
            grillTimeoutMinutes: 15,
            continueTasks: true,
            ciWake: 'all' as const,
            tests: true,
            review: { code: false, visual: true },
            delivery: defaultAutopilotPolicy('full').delivery,
        };
        writeAutopilotProfile('off', offPrefs, storage);
        writeAutopilotProfile('safe', safePrefs, storage);
        writeAutopilotProfile('full', fullPrefs, storage);
        expect(readAutopilotProfiles(storage)).toEqual({
            off: offPrefs,
            safe: safePrefs,
            full: fullPrefs,
        });

        const profiles = readAutopilotProfiles(storage);
        // Remembered per-level profiles apply independently to new chats and clamp to each level's ceiling.
        expect(startingAutopilotPolicy(undefined, 'off', undefined, undefined, profiles)).toMatchObject({
            level: 'off',
            permissions: 'full',
            grill: false,
            continueTasks: true,
            ciWake: 'failures',
            tests: true,
            review: { code: true, visual: false },
            delivery: { mode: 'merge-checkout', triage: { enabled: false, autoReply: false, mergeWhenReady: false } },
        });
        expect(startingAutopilotPolicy(undefined, 'safe', undefined, undefined, profiles)).toMatchObject({
            level: 'safe',
            permissions: 'full',
            grill: true,
            grillTimeoutMinutes: 10,
            continueTasks: false,
            ciWake: 'off',
            tests: false,
            review: { code: true, visual: true },
            delivery: { mode: 'pr', triage: { enabled: true, autoReply: true, mergeWhenReady: false } },
        });
        expect(startingAutopilotPolicy(undefined, 'full', undefined, undefined, profiles)).toMatchObject({
            level: 'full',
            permissions: 'full',
            grill: false,
            grillTimeoutMinutes: 15,
            tests: true,
            review: { code: false, visual: true },
            delivery: { mode: 'pr', triage: { enabled: true, autoReply: true, mergeWhenReady: false } },
        });
    });
});
