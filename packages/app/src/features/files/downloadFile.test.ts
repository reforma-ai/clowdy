import { toast } from '@clowdy/components/Toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { saveFile } from '../../platform/saveFile';
import {
    canDownloadOutsidePath,
    canDownloadRemoteFile,
    downloadBlobFile,
    downloadFileName,
    downloadOutsideFile,
    downloadPlaceFile,
    imageDownloadName,
    loadShownImage,
} from './downloadFile';

import type { Transport } from '../../daemon/transport';

vi.mock('../../platform/saveFile', () => ({
    saveFile: vi.fn(async () => undefined),
}));

vi.mock('@clowdy/components/Toast', () => ({
    toast: {
        error: vi.fn(),
        progress: vi.fn(() => ({ update: vi.fn(), close: vi.fn() })),
    },
}));

describe('downloadFile helpers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('extracts filenames from POSIX and Windows paths and appends missing image extensions', () => {
        expect(downloadFileName('/root/Clowdy/clowdy-android-nightly.p12')).toBe('clowdy-android-nightly.p12');
        expect(downloadFileName('C:\\Users\\max\\notes.txt')).toBe('notes.txt');
        expect(downloadFileName('')).toBe('download');

        expect(imageDownloadName('Dashboard screenshot', 'image/png')).toBe('Dashboard screenshot.png');
        expect(imageDownloadName('Before/after', 'image/png')).toBe('Before_after.png');
        expect(imageDownloadName('v1.5', 'image/png')).toBe('v1.5.png');
        expect(imageDownloadName('shot.webp', 'image/png')).toBe('shot.webp');
        expect(imageDownloadName('photo', 'image/jpeg')).toBe('photo.jpg');
    });

    it('gates remote downloads on localFilesystem and outside downloads on pathFile capability', () => {
        const local = {
            isLocal: true,
            capabilities: { localFilesystem: true, pathFile: true },
            getFileAtPath: vi.fn(),
        } as unknown as Transport;
        const remoteOld = {
            isLocal: false,
            capabilities: { localFilesystem: false, pathFile: false },
            getFileAtPath: vi.fn(),
        } as unknown as Transport;
        const remoteNew = {
            isLocal: false,
            capabilities: { localFilesystem: false, pathFile: true },
            getFileAtPath: vi.fn(),
        } as unknown as Transport;

        expect(canDownloadRemoteFile(local)).toBe(false);
        expect(canDownloadOutsidePath(local)).toBe(false);

        expect(canDownloadRemoteFile(remoteOld)).toBe(true);
        expect(canDownloadOutsidePath(remoteOld)).toBe(false);

        expect(canDownloadRemoteFile(remoteNew)).toBe(true);
        expect(canDownloadOutsidePath(remoteNew)).toBe(true);
    });

    it('downloads project files and outside files through saveFile and reports failures via toast', async () => {
        const binary = new Blob([new Uint8Array([1, 2, 3])]);
        const read = vi.fn(async () => ({ kind: 'binary' as const, blob: binary, version: 'v1' }));
        const getFileAtPath = vi.fn(async () => binary);
        const transport = {
            fileSystem: vi.fn(() => ({ read })),
            getFileAtPath,
        } as unknown as Transport;
        const place = { folder: { id: 'fld_1', path: '/repo' } };

        await downloadPlaceFile(transport, 'prj_1', place, 'build/app.apk');
        expect(read).toHaveBeenCalledWith('build/app.apk');
        expect(saveFile).toHaveBeenCalledWith('app.apk', binary);

        await downloadOutsideFile(transport, 'prj_1', place, '/root/Clowdy/key.p12');
        expect(getFileAtPath).toHaveBeenCalledWith(
            'prj_1',
            { folderId: 'fld_1', workspaceId: undefined },
            '/root/Clowdy/key.p12'
        );
        expect(saveFile).toHaveBeenCalledWith('key.p12', binary);

        getFileAtPath.mockRejectedValueOnce(new Error('forbidden'));
        await downloadOutsideFile(transport, 'prj_1', place, '/etc/hosts');
        expect(toast.error).toHaveBeenCalledWith({ message: 'Couldn’t download hosts' });
    });

    it('shows a progress toast only when a download takes longer than 700ms and closes it before saveFile', async () => {
        vi.useFakeTimers();
        let resolveBlob!: (blob: Blob) => void;
        const close = vi.fn();
        vi.mocked(toast.progress).mockReturnValueOnce({ update: vi.fn(), close });

        const task = downloadBlobFile(
            'big.apk',
            () =>
                new Promise<Blob>(resolve => {
                    resolveBlob = resolve;
                })
        );

        await vi.advanceTimersByTimeAsync(699);
        expect(toast.progress).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(toast.progress).toHaveBeenCalledOnce();

        resolveBlob(new Blob(['ok']));
        await task;
        expect(close).toHaveBeenCalledOnce();
        expect(saveFile).toHaveBeenCalledOnce();
    });

    it('reads a data: image without fetching it', async () => {
        const fetched = vi.spyOn(globalThis, 'fetch');
        const svg = await loadShownImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg>Шаг, 1</svg>')}`);
        expect(svg.type).toBe('image/svg+xml');
        expect(await svg.text()).toBe('<svg>Шаг, 1</svg>');
        expect(await (await loadShownImage(`data:image/png;base64,${btoa('png')}`)).text()).toBe('png');
        expect(fetched).not.toHaveBeenCalled();
        fetched.mockRestore();
    });
});
