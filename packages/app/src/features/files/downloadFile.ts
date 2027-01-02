import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowDown } from '@clowdy/icons/14';

import { saveFile } from '../../platform/saveFile';
import { isRemoteDaemon } from '../remote/useRemoteMode';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { Place } from '../sidePanel/currentPlace';

const PROGRESS_DELAY_MS = 700;

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
};

const KNOWN_IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|tiff?)$/i;

type DownloadTransport = Parameters<typeof isRemoteDaemon>[0];
type OutsideDownloadTransport =
    | (NonNullable<DownloadTransport> & Partial<Pick<Transport, 'getFileAtPath'>>)
    | undefined;

/** Last non-empty segment of a POSIX or Windows path. */
export function downloadFileName(path: string): string {
    return path.split(/[\\/]/).filter(Boolean).at(-1) ?? 'download';
}

/** Filename for an image preview or output, preserving slashes as underscores and adding an extension when missing. */
export function imageDownloadName(label: string, mimeType?: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Filenames must not contain control characters
    const clean = (label.trim() || 'image').replace(/[/\\\u0000-\u001f]/g, '_');
    const safe = !clean || clean === '.' || clean === '..' ? 'image' : clean;
    if (KNOWN_IMAGE_EXTENSION.test(safe)) return safe;
    const ext = mimeType ? IMAGE_EXTENSIONS[mimeType.toLowerCase()] : undefined;
    return ext ? `${safe}${ext}` : safe;
}

/** Whether Download menu actions should appear for files on this transport (mobile, web, and remote desktop). */
export function canDownloadRemoteFile(transport?: DownloadTransport): boolean {
    return isRemoteDaemon(transport);
}

/** Whether an outside-project path (home or temp folder) can be downloaded from this transport. */
export function canDownloadOutsidePath(transport?: OutsideDownloadTransport): boolean {
    if (!isRemoteDaemon(transport) || !transport?.getFileAtPath) return false;
    return transport.capabilities ? transport.capabilities.pathFile === true : true;
}

/** Loads a blob with a delayed progress toast for slow transfers, then hands it to `saveFile`. */
export async function downloadBlobFile(
    name: string,
    load: () => Promise<Blob>,
    resolveName?: (blob: Blob) => string
): Promise<void> {
    let progress: ReturnType<typeof toast.progress> | undefined;
    const timer = setTimeout(() => {
        progress = toast.progress({
            title: m.desktop_settings_dictation_download_progress({ name }),
            icon: ArrowDown,
        });
    }, PROGRESS_DELAY_MS);

    try {
        const blob = await load();
        clearTimeout(timer);
        progress?.close();
        progress = undefined;
        await saveFile(resolveName ? resolveName(blob) : name, blob);
    } catch {
        toast.error({ message: m.desktop_connections_couldn_t_download_v0({ v0: name }) });
    } finally {
        clearTimeout(timer);
        progress?.close();
    }
}

/** Downloads an image blob and appends an extension derived from its MIME type when `label` has none. */
export function downloadImageBlob(label: string, load: () => Promise<Blob>): Promise<void> {
    const clean = imageDownloadName(label);
    return downloadBlobFile(clean, load, blob => imageDownloadName(label, blob.type));
}

/** The bytes of a shown image. A `data:` address is decoded here, since the web app's policy does not let it be fetched. */
export async function loadShownImage(src: string): Promise<Blob> {
    const data = /^data:([^,;]*)([^,]*),(.*)$/s.exec(src);
    if (data) {
        const [, type = '', options = '', body = ''] = data;
        const text = decodeURIComponent(body);
        return new Blob(
            [options.endsWith(';base64') ? Uint8Array.from(atob(text), char => char.charCodeAt(0)) : text],
            {
                type,
            }
        );
    }
    const response = await fetch(src);
    if (!response.ok) throw new Error('Image unavailable');
    return response.blob();
}

/** Downloads a file inside a project folder or worktree through `fs/file`. */
export function downloadPlaceFile(
    transport: Transport,
    projectId: ProjectId,
    place: Place,
    relative: string
): Promise<void> {
    const name = downloadFileName(relative);
    return downloadBlobFile(name, async () => {
        const file = await transport.fileSystem(projectId, place.folder.id, place.workspace?.id).read(relative);
        return file.kind === 'binary' ? file.blob : new Blob([file.text], { type: 'text/plain;charset=utf-8' });
    });
}

/** Downloads a file from an owner-allowed path (project, home, or temp folder) through `path/file`. */
export function downloadOutsideFile(
    transport: Transport,
    projectId: ProjectId,
    place: Place,
    path: string
): Promise<void> {
    const name = downloadFileName(path);
    return downloadBlobFile(name, () =>
        transport.getFileAtPath(projectId, { folderId: place.folder.id, workspaceId: place.workspace?.id }, path)
    );
}
