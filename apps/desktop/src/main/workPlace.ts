import { existsSync, rmSync, writeFileSync } from 'node:fs';

import type { WorkPlace } from '../shared/backends';

/** Keeps which devices the app uses: work on this computer is off while `file` is there, and the connections to other devices have a pause of their own. */
export function createWorkPlace({
    file,
    isPaused,
    setPaused,
    reloadWindows,
}: {
    file: string;
    isPaused: () => boolean;
    setPaused: (paused: boolean) => void;
    reloadWindows: () => void;
}): { read: () => WorkPlace; set: (place: WorkPlace) => void } {
    return {
        read: () => (existsSync(file) ? 'remote' : isPaused() ? 'local' : 'all'),
        set: place => {
            const isOff = place === 'remote';
            const wasOff = existsSync(file);
            // Refused while a device is being set up, before anything has changed.
            setPaused(place === 'local');
            if (isOff === wasOff) return;
            if (isOff) writeFileSync(file, '', { mode: 0o600 });
            else rmSync(file, { force: true });
            // A window is built with this computer as a device or without it.
            reloadWindows();
        },
    };
}
