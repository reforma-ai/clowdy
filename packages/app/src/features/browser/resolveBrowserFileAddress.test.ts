import { describe, expect, it, vi } from 'vitest';

import { pathFromFileUrl, resolveRemoteBrowserFileAddress } from './resolveBrowserFileAddress';

const FOLDER = { id: 'fld_1', path: '/root/project' };
const PLACE = { folder: FOLDER };

describe('pathFromFileUrl', () => {
    it('decodes POSIX and Windows local file URLs and rejects remote or non-file URLs', () => {
        expect(pathFromFileUrl('file:///root/project/my%20page.html')).toBe('/root/project/my page.html');
        expect(pathFromFileUrl('file:///C:/Users/dev/page.html')).toBe('C:/Users/dev/page.html');
        expect(pathFromFileUrl('file://nas/share/page.html')).toBeNull();
        expect(pathFromFileUrl('https://example.com/page.html')).toBeNull();
    });
});

describe('resolveRemoteBrowserFileAddress', () => {
    it('resolves a browsable file inside the active place to its daemon preview URL', async () => {
        const resolvePath = vi.fn(async () => ({
            path: '/root/project/research/layout.html',
            relative: 'research/layout.html',
            kind: 'file' as const,
        }));
        const createFilePreview = vi.fn(async () => ({
            url: 'http://127.0.0.1:41234/p/token/research/layout.html',
        }));

        const result = await resolveRemoteBrowserFileAddress('file:///root/project/research/layout.html', {
            transport: {
                isLocal: false,
                capabilities: {
                    localFilesystem: false,
                    localClientTrust: false,
                    healthRequiresAuth: true,
                    protocolHeader: 'x-clowdy-protocol',
                    protocolVersion: 1,
                    filePreview: true,
                },
                resolvePath,
                createFilePreview,
            },
            projectId: 'prj_1',
            place: PLACE,
        });

        expect(result).toEqual({ ok: true, url: 'http://127.0.0.1:41234/p/token/research/layout.html' });
        expect(resolvePath).toHaveBeenCalledExactlyOnceWith(
            'prj_1',
            { folderId: 'fld_1' },
            '/root/project/research/layout.html'
        );
        expect(createFilePreview).toHaveBeenCalledExactlyOnceWith(
            'prj_1',
            { folderId: 'fld_1' },
            'research/layout.html'
        );
    });

    it('rejects non-browsable files, paths outside the place, and older daemons without filePreview', async () => {
        const baseCaps = {
            localFilesystem: false,
            localClientTrust: false,
            healthRequiresAuth: true,
            protocolHeader: 'x-clowdy-protocol',
            protocolVersion: 1,
        };
        const createFilePreview = vi.fn(async () => ({ url: 'http://127.0.0.1:41234/p/t/a.html' }));

        expect(
            await resolveRemoteBrowserFileAddress('file:///root/project/src/app.ts', {
                transport: {
                    isLocal: false,
                    capabilities: { ...baseCaps, filePreview: true },
                    resolvePath: vi.fn(async () => ({
                        path: '/root/project/src/app.ts',
                        relative: 'src/app.ts',
                        kind: 'file' as const,
                    })),
                    createFilePreview,
                },
                projectId: 'prj_1',
                place: PLACE,
            })
        ).toEqual({ ok: false, reason: 'unavailable' });

        expect(
            await resolveRemoteBrowserFileAddress('file:///etc/passwd', {
                transport: {
                    isLocal: false,
                    capabilities: { ...baseCaps, filePreview: true },
                    resolvePath: vi.fn(async () => ({
                        path: '/etc/passwd',
                        relative: null,
                        kind: 'file' as const,
                    })),
                    createFilePreview,
                },
                projectId: 'prj_1',
                place: PLACE,
            })
        ).toEqual({ ok: false, reason: 'unavailable' });

        expect(
            await resolveRemoteBrowserFileAddress('file:///root/project/layout.html', {
                transport: {
                    isLocal: false,
                    capabilities: { ...baseCaps, filePreview: false },
                    resolvePath: vi.fn(),
                    createFilePreview,
                },
                projectId: 'prj_1',
                place: PLACE,
            })
        ).toEqual({ ok: false, reason: 'unsupported' });

        expect(createFilePreview).not.toHaveBeenCalled();
    });
});
