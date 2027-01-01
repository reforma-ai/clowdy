import { isBrowsableFile } from '../../bridge/browser';
import { canPreviewFileInRemoteBrowser } from './useOpenFileInBrowser';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { isRemoteDaemon } from '../remote/useRemoteMode';
import type { Place } from '../sidePanel/currentPlace';

type AddressPreviewTransport =
    | (NonNullable<Parameters<typeof isRemoteDaemon>[0]> &
          Partial<Pick<Transport, 'resolvePath' | 'createFilePreview'>>)
    | undefined;

/** Extracts a filesystem path from a `file:` URL, normalizing Windows `/C:/...` paths back to `C:/...`. */
export function pathFromFileUrl(value: string): string | null {
    const parsed = URL.parse(value);
    if (!parsed || parsed.protocol !== 'file:' || parsed.hostname !== '' || parsed.username || parsed.password)
        return null;
    try {
        const decoded = decodeURIComponent(parsed.pathname);
        return /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1) : decoded;
    } catch {
        return null;
    }
}

export type RemoteFileAddressResult = { ok: true; url: string } | { ok: false; reason: 'unsupported' | 'unavailable' };

/**
 * Turns a `file:` URL typed or pasted into a remote Browser tab's address bar into a confined daemon loopback preview URL
 * when the path resolves to a browsable file inside the active place.
 */
export async function resolveRemoteBrowserFileAddress(
    fileAddress: string,
    options: {
        transport?: AddressPreviewTransport;
        projectId?: ProjectId;
        place?: Place;
    }
): Promise<RemoteFileAddressResult> {
    const { transport, projectId, place } = options;
    if (
        !transport ||
        !projectId ||
        !place ||
        !canPreviewFileInRemoteBrowser(transport) ||
        !transport.resolvePath ||
        !transport.createFilePreview
    ) {
        return { ok: false, reason: 'unsupported' };
    }
    const filePath = pathFromFileUrl(fileAddress);
    if (!filePath) return { ok: false, reason: 'unsupported' };

    const placeRef = { folderId: place.folder.id, ...(place.workspace && { workspaceId: place.workspace.id }) };
    try {
        const resolved = await transport.resolvePath(projectId, placeRef, filePath);
        if (resolved.kind !== 'file' || resolved.relative === null || !isBrowsableFile(resolved.relative)) {
            return { ok: false, reason: 'unavailable' };
        }
        const { url } = await transport.createFilePreview(projectId, placeRef, resolved.relative);
        return { ok: true, url };
    } catch {
        return { ok: false, reason: 'unavailable' };
    }
}
