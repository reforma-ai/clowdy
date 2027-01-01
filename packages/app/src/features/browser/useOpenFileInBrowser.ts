import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { fileUrl } from '../../bridge/browser';
import { type PlaceTransportTarget, useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectUi, useRootStore } from '../../stores';
import { useBrowserEnabled } from '../../stores/useBrowserEnabled';
import { isRemoteDaemon } from '../remote/useRemoteMode';
import { isSamePlace, type Place } from '../sidePanel/currentPlace';
import { openOnBoundDevice } from './deviceBrowser';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

type PreviewTransport =
    | (NonNullable<Parameters<typeof isRemoteDaemon>[0]> & Partial<Pick<Transport, 'createFilePreview'>>)
    | undefined;

export interface OpenBrowserFileTarget {
    /** Absolute path on the file's machine (used for local `file:` URLs). */
    path: string;
    /** Project, place, and relative path inside the checkout (used for remote daemon file preview). */
    projectId?: ProjectId;
    place?: Place;
    relative?: string;
}

export interface OpenFileInBrowserOptions {
    target?: PlaceTransportTarget;
    /** Paths outside a project folder only open via a local `file:` URL, never through remote place preview. */
    outside?: boolean;
}

/** Whether a remote transport supports creating a read-only loopback preview URL for project files. */
export function canPreviewFileInRemoteBrowser(transport?: PreviewTransport): boolean {
    if (!isRemoteDaemon(transport) || !transport?.createFilePreview) return false;
    return transport.capabilities ? transport.capabilities.filePreview === true : true;
}

/**
 * What a menu of a file calls to show it in a tab of the Browser:
 * - On this computer (desktop app), opens the side panel's Browser tab at the file's `file:` address.
 * - On a remote daemon that supports `filePreview`, requests a confined loopback preview URL from that daemon
 *   and opens it in the bound device's Browser tab (native routed tab on desktop, hosted Chromium on web/mobile).
 * Returns `undefined` when the built-in Browser tab is off, on compact phone screens, on a web page against a local
 * daemon without a desktop browser, for remote paths outside a project folder, or on an older remote daemon without `filePreview`.
 */
export function useOpenFileInBrowser(
    options?: OpenFileInBrowserOptions
): ((target: string | OpenBrowserFileTarget) => void) | undefined {
    const root = useRootStore();
    const ui = useProjectUi();
    const transport = useOptionalPlaceTransport(options?.target);
    const remote = isRemoteDaemon(transport);
    const enabled = useBrowserEnabled();
    // Drawn on a server in a test, where there is no window.
    const browser = typeof window === 'undefined' ? undefined : window.desktop?.browser;

    if (!enabled) return undefined;

    if (!remote) {
        if (!browser) return undefined;

        return target => {
            const path = typeof target === 'string' ? target : target.path;
            const url = fileUrl(path);

            if (!url) return;

            ui.openSidePanelTab('browser');
            void browser
                .command({ type: 'new', url })
                .catch(() => toast.error({ message: m.desktop_connections_couldn_t_open_the_file_in_the_browser() }));
        };
    }

    if (options?.outside || !canPreviewFileInRemoteBrowser(transport) || !transport?.createFilePreview)
        return undefined;

    return target => {
        if (typeof target === 'string' || !target.projectId || !target.place || !target.relative) return;

        const { projectId, place, relative } = target;
        const placeRef = { folderId: place.folder.id, ...(place.workspace && { workspaceId: place.workspace.id }) };

        void transport.createFilePreview(projectId, placeRef, relative).then(
            ({ url }) => {
                const session = root.sessionForTransport(transport);
                const uiProjectId = session ? root.uiProjectIdFor(projectId, [session]) : ui.projectId;
                const daemonId = root.daemonIdForTransport(transport);
                const targetUi = root.ui.forProject(uiProjectId);
                const sameDaemon = !daemonId || root.panelPlaceBinding(uiProjectId)?.daemonId === daemonId;
                const samePlace = targetUi.sidePanelPlace !== null && isSamePlace(targetUi.sidePanelPlace, place);
                if (!sameDaemon || !samePlace) {
                    targetUi.setSidePanelPlace(place, daemonId);
                }
                if (!openOnBoundDevice(root, uiProjectId, url)) {
                    toast.error({ message: m.desktop_connections_couldn_t_open_the_file_in_the_browser() });
                }
            },
            () => {
                toast.error({ message: m.desktop_connections_couldn_t_open_the_file_in_the_browser() });
            }
        );
    };
}
