import { defaultAutopilotPolicy } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    readCustomAutopilotPreset,
    readRememberedAutopilotPolicy,
    readRememberedMode,
    startingAutopilotPolicy,
    startingMode,
    writeCustomAutopilotPreset,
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

    it('persists and restores remembered AutopilotPolicy and derives starting policy precedence', () => {
        const storage = memory();
        const custom = {
            ...defaultAutopilotPolicy('full'),
            level: 'custom' as const,
            lastActiveLevel: 'custom' as const,
            review: { code: true, visual: false },
        };

        expect(readRememberedAutopilotPolicy(storage)).toBeUndefined();
        expect(readCustomAutopilotPreset(storage)).toBeUndefined();
        writeRememberedAutopilotPolicy(custom, storage);
        expect(readRememberedAutopilotPolicy(storage)).toEqual(custom);
        expect(readCustomAutopilotPreset(storage)).toEqual(custom);
        expect(readRememberedMode(storage)).toBe('autopilot');

        const standaloneCustom = {
            ...defaultAutopilotPolicy('custom'),
            review: { code: false, visual: true },
        };
        writeCustomAutopilotPreset(standaloneCustom, storage);
        expect(
            startingAutopilotPolicy(undefined, 'custom', undefined, undefined, readCustomAutopilotPreset(storage))
        ).toEqual(standaloneCustom);

        expect(startingAutopilotPolicy(undefined, 'off', custom)).toEqual(defaultAutopilotPolicy('off'));
        expect(startingAutopilotPolicy('default', undefined, custom)).toEqual(defaultAutopilotPolicy('off'));
        expect(startingAutopilotPolicy(undefined, undefined, custom)).toEqual(custom);
        expect(startingAutopilotPolicy(undefined, undefined, undefined, 'default')).toEqual(
            defaultAutopilotPolicy('off')
        );
    });
});
