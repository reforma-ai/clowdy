import { defaultAutopilotPolicy } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    readAutopilotPreferences,
    readRememberedAutopilotPolicy,
    readRememberedMode,
    startingAutopilotPolicy,
    startingMode,
    writeAutopilotPreferences,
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

    it('starts a chat in the mode its project asks for, else the last one picked, else Autopilot on', () => {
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
        expect(startingAutopilotPolicy(undefined, undefined, tweakedFull)).toEqual(tweakedFull);
        expect(startingAutopilotPolicy(undefined, undefined, undefined, 'default')).toEqual(
            defaultAutopilotPolicy('off')
        );

        const prefs = {
            grill: true,
            review: { code: true, visual: true },
            delivery: defaultAutopilotPolicy('full').delivery,
        };
        writeAutopilotPreferences(prefs, storage);
        expect(readAutopilotPreferences(storage)).toEqual(prefs);

        // Remembered preferences apply to new chats filtered to the starting level ceiling.
        expect(startingAutopilotPolicy(undefined, 'off', undefined, undefined, prefs)).toMatchObject({
            level: 'off',
            grill: true,
            review: { code: true, visual: true },
            delivery: { mode: 'keep', triage: { enabled: false, autoReply: false, mergeWhenReady: false } },
        });
        expect(startingAutopilotPolicy(undefined, 'safe', undefined, undefined, prefs)).toMatchObject({
            level: 'safe',
            grill: true,
            review: { code: true, visual: true },
            delivery: { mode: 'pr', triage: { enabled: true, autoReply: false, mergeWhenReady: false } },
        });
    });
});
