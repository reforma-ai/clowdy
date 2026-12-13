import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { fileUrl } from '../../../shared/browser';
import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectUi } from '../../stores';
import { useBrowserEnabled } from '../../stores/useBrowserEnabled';
import { useRemoteMode } from '../remote/useRemoteMode';

/**
 * What a menu of a file calls to show it in a tab of the Browser: opens the side panel's Browser tab and sends the file's `file:` address, given where the file is on the disk.
 * The browser is this computer's, and so are the files it opens, so there is nothing where the daemon is remote (its paths are not on this computer) and where the window has no
 * browser (a page outside the desktop app) or where the built-in browser is turned off in Settings (a `file:` page has no other place to open than that browser). The menu then has no Open
 * in Browser.
 */
export function useOpenFileInBrowser(): ((path: string) => void) | undefined {
    const ui = useProjectUi();
    const { remote } = useRemoteMode(useOptionalPlaceTransport());
    const enabled = useBrowserEnabled();
    // Drawn on a server in a test, where there is no window.
    const browser = typeof window === 'undefined' ? undefined : window.desktop?.browser;

    if (remote || !browser || !enabled) return undefined;

    return path => {
        const url = fileUrl(path);

        if (!url) return;

        ui.openSidePanelTab('browser');
        void browser
            .command({ type: 'new', url })
            .catch(() => toast.error({ message: m.desktop_connections_couldn_t_open_the_file_in_the_browser() }));
    };
}
