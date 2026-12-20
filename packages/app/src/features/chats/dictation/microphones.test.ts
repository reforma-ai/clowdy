import { describe, expect, it, vi } from 'vitest';

import { microphoneList, readMicrophones } from './microphones';

import type { MicrophoneSource } from './microphones';

const device = (kind: MediaDeviceKind, deviceId: string, label: string) =>
    ({ kind, deviceId, label, groupId: 'g' }) as MediaDeviceInfo;

describe('microphoneList', () => {
    it('lists the audio inputs by name without the default aliases', () => {
        expect(
            microphoneList([
                device('audioinput', 'default', 'Default - MacBook Microphone'),
                device('audioinput', 'communications', 'Communications - Headset'),
                device('audioinput', 'mac', 'MacBook Microphone'),
                device('audioinput', 'usb', 'USB Microphone'),
                device('audiooutput', 'speakers', 'Speakers'),
            ])
        ).toEqual({
            kind: 'listed',
            devices: [
                { id: 'mac', label: 'MacBook Microphone' },
                { id: 'usb', label: 'USB Microphone' },
            ],
        });
    });

    it('is locked while the system hides the names', () => {
        expect(microphoneList([device('audioinput', '', '')])).toEqual({ kind: 'locked' });
    });
});

describe('readMicrophones', () => {
    const source = (access: Awaited<ReturnType<MicrophoneSource['access']>>): MicrophoneSource => ({
        access: vi.fn(async () => access),
        devices: vi.fn(async () => [device('audioinput', 'usb', 'USB Microphone')]),
        onChange: () => () => undefined,
    });

    it('does not read the devices before macOS allows the microphone', async () => {
        const locked = source('other');

        expect(await readMicrophones(locked)).toEqual({ kind: 'locked' });
        expect(locked.devices).not.toHaveBeenCalled();
    });

    it('reads them once it is allowed, or where the system has no such permission', async () => {
        for (const access of ['allowed', undefined] as const)
            expect(await readMicrophones(source(access))).toEqual({
                kind: 'listed',
                devices: [{ id: 'usb', label: 'USB Microphone' }],
            });
    });
});
