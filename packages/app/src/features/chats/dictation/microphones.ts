import { useEffect, useState } from 'react';

import type { MicrophoneOption } from './microphoneChoice';

/**
 * The microphones Settings > Dictation can offer:
 * - `loading`: not read yet
 * - `locked`: Clowdy may not use the microphone yet, so the system does not name the devices; nothing is asked to find out
 * - `listed`: the inputs by name, the system's default aliases left out (the page has its own System default)
 */
export type MicrophoneList =
    | { kind: 'loading' }
    | { kind: 'locked' }
    | { kind: 'listed'; devices: readonly MicrophoneOption[] };

/** What the list is read from: the page's devices, and on macOS the system's answer about the microphone. */
export interface MicrophoneSource {
    /** Whether the system lets Clowdy use the microphone; `undefined` where it has no such permission or cannot tell. */
    access: () => Promise<'allowed' | 'other' | undefined>;
    devices: () => Promise<readonly MediaDeviceInfo[]>;
    /** Calls back when a device is plugged in or out, or the window comes back to the front. Returns a function that stops listening. */
    onChange: (listener: () => void) => () => void;
}

/** Ids Chromium gives the system's current default inputs, not devices of their own. */
const ALIASES = new Set(['default', 'communications']);

/** The audio inputs by name, or `locked` when the system hides their names (no permission yet). */
export function microphoneList(devices: readonly MediaDeviceInfo[]): MicrophoneList {
    const inputs = devices.filter(device => device.kind === 'audioinput');

    if (inputs.some(device => !device.label)) return { kind: 'locked' };

    return {
        kind: 'listed',
        devices: inputs
            .filter(device => device.deviceId && !ALIASES.has(device.deviceId))
            .map(device => ({ id: device.deviceId, label: device.label })),
    };
}

/**
 * Reads the list without asking for anything: on macOS only once the system already allows the microphone, elsewhere from the names the page
 * already sees. Listing devices never opens a microphone.
 */
export async function readMicrophones(source: MicrophoneSource): Promise<MicrophoneList> {
    if ((await source.access()) === 'other') return { kind: 'locked' };

    return microphoneList(await source.devices());
}

function browserSource(): MicrophoneSource | undefined {
    const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;

    if (!media?.enumerateDevices) return undefined;

    const desktop = window.desktop;

    return {
        access: async () => {
            if (desktop?.platform !== 'darwin' || !desktop.systemAccess) return undefined;

            const status = await desktop.systemAccess.status().catch(() => undefined);

            return status?.microphone === 'allowed' ? 'allowed' : 'other';
        },
        devices: () => media.enumerateDevices(),
        onChange: listener => {
            media.addEventListener('devicechange', listener);
            window.addEventListener('focus', listener);

            return () => {
                media.removeEventListener('devicechange', listener);
                window.removeEventListener('focus', listener);
            };
        },
    };
}

/** The microphones for the page, read again whenever a device comes or goes. */
export function useMicrophones(source: MicrophoneSource | undefined = browserSource(), refreshKey = 0): MicrophoneList {
    const [list, setList] = useState<MicrophoneList>(source ? { kind: 'loading' } : { kind: 'locked' });

    // The browser's source is made on every render; its parts are the same, so the list is read once and on its changes.
    useEffect(() => {
        if (!source) return;

        let current = 0;
        const refresh = () => {
            const request = ++current;

            void readMicrophones(source).then(
                value => request === current && setList(value),
                () => request === current && setList({ kind: 'locked' })
            );
        };
        const stop = source.onChange(refresh);

        refresh();

        return () => {
            current++;
            stop();
        };
    }, [refreshKey]);

    return list;
}
