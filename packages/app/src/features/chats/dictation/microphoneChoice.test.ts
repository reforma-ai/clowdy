import { describe, expect, it } from 'vitest';

import { MicrophoneChoice } from './microphoneChoice';

function memory() {
    const values = new Map<string, string>();

    return {
        values,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
    };
}

describe('MicrophoneChoice', () => {
    it('starts on the system default and keeps a chosen device with its name', () => {
        const storage = memory();

        expect(new MicrophoneChoice(storage).chosen).toBeNull();

        new MicrophoneChoice(storage).choose({ id: 'usb', label: 'USB Microphone' });

        expect(new MicrophoneChoice(storage).chosen).toEqual({ id: 'usb', label: 'USB Microphone' });
    });

    it('forgets the device when the default is chosen again, and ignores a broken value', () => {
        const storage = memory();
        const choice = new MicrophoneChoice(storage);

        choice.choose({ id: 'usb', label: 'USB Microphone' });
        choice.choose(null);
        expect(storage.values.size).toBe(0);

        storage.values.set('clowdy:dictation-microphone', '{"id":42}');
        expect(new MicrophoneChoice(storage).chosen).toBeNull();
    });
});
