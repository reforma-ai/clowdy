import { isRemoteDaemon } from '../features/remote/useRemoteMode';
import { browseFolders } from './BrowseFolderDialog';

import type { Transport } from '../daemon/transport';

/**
 * What asks for folders of the device behind `transport`: the system's dialog on this computer, a list of the device's folders on any other.
 * It resolves to nothing when the user chose none. Undefined where neither can be shown: a browser page of this computer, or a device too old to list its folders.
 */
export function folderChooser(transport?: Transport, deviceName?: string): (() => Promise<string[]>) | undefined {
    if (isRemoteDaemon(transport)) {
        return transport?.listDirectories && (() => browseFolders(transport, deviceName));
    }
    const choose = window.desktop?.chooseDirectories;
    // A dialog that fails to open is a dialog that was closed.
    return choose && (() => choose().catch(() => []));
}
