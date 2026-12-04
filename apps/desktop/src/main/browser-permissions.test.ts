import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
    dialog: { showMessageBox: vi.fn(), showSaveDialogSync: vi.fn() },
}));

import { dialog } from 'electron';

import { installBrowserPermissions } from './browser';

import type { BaseWindow, MessageBoxOptions, Session, WebContents } from 'electron';

function setup() {
    const methods = {
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setDevicePermissionHandler: vi.fn(),
        setDisplayMediaRequestHandler: vi.fn(),
        on: vi.fn(),
    };
    const window = { isDestroyed: () => false } as BaseWindow;
    const contents = { id: 1 } as WebContents;
    installBrowserPermissions(methods as unknown as Session, id => (id === 1 ? window : undefined));
    const check = methods.setPermissionCheckHandler.mock.calls[0]![0] as NonNullable<
        Parameters<Session['setPermissionCheckHandler']>[0]
    >;
    const request = methods.setPermissionRequestHandler.mock.calls[0]![0] as NonNullable<
        Parameters<Session['setPermissionRequestHandler']>[0]
    >;
    return {
        check: (
            permission: Parameters<typeof check>[1],
            details: Parameters<typeof check>[3] = { isMainFrame: true }
        ) => check(contents, permission, 'https://example.com', details),
        request: (permission: Parameters<typeof request>[1], details: Parameters<typeof request>[3]) =>
            new Promise<boolean>(resolve => request(contents, permission, resolve, details)),
    };
}

beforeEach(() =>
    vi.mocked(dialog.showMessageBox).mockReset().mockResolvedValue({ response: 1, checkboxChecked: false })
);

describe('browser permissions', () => {
    it('does not grant the camera when only microphone access was approved', async () => {
        const browser = setup();
        expect(
            await browser.request('media', {
                isMainFrame: true,
                requestingUrl: 'https://example.com/page',
                mediaTypes: ['audio'],
            })
        ).toBe(true);
        expect(browser.check('media', { isMainFrame: true, mediaType: 'audio' })).toBe(true);
        expect(browser.check('media', { isMainFrame: true, mediaType: 'video' })).toBe(false);
        expect(
            await browser.request('media', {
                isMainFrame: true,
                requestingUrl: 'https://example.com/page',
                mediaTypes: ['video'],
            })
        ).toBe(true);
        expect(dialog.showMessageBox).toHaveBeenCalledTimes(2);
        expect(
            (vi.mocked(dialog.showMessageBox).mock.calls as unknown as [BaseWindow, MessageBoxOptions][])[0]![1].message
        ).toContain('microphone');
        expect(
            (vi.mocked(dialog.showMessageBox).mock.calls as unknown as [BaseWindow, MessageBoxOptions][])[1]![1].message
        ).toContain('camera');
    });

    it('limits file access to the approved path and access mode', async () => {
        const browser = setup();
        expect(
            await browser.request('fileSystem', {
                isMainFrame: true,
                requestingUrl: 'https://example.com/',
                filePath: '/tmp/one',
                fileAccessType: 'readable',
            })
        ).toBe(true);
        expect(
            browser.check('fileSystem', { isMainFrame: true, filePath: '/tmp/one', fileAccessType: 'readable' })
        ).toBe(true);
        expect(
            browser.check('fileSystem', { isMainFrame: true, filePath: '/tmp/one', fileAccessType: 'writable' })
        ).toBe(false);
        expect(
            browser.check('fileSystem', { isMainFrame: true, filePath: '/tmp/two', fileAccessType: 'readable' })
        ).toBe(false);
    });

    it('asks each time before opening an external app and refuses local file URLs', async () => {
        const browser = setup();
        const details = {
            isMainFrame: true,
            requestingUrl: 'https://example.com/',
            externalURL: 'mailto:hello@example.com',
        };
        expect(await browser.request('openExternal', details)).toBe(true);
        expect(await browser.request('openExternal', details)).toBe(true);
        expect(await browser.request('openExternal', { ...details, externalURL: 'file:///etc/passwd' })).toBe(false);
        expect(dialog.showMessageBox).toHaveBeenCalledTimes(2);
        expect(
            (vi.mocked(dialog.showMessageBox).mock.calls as unknown as [BaseWindow, MessageBoxOptions][])[0]![1].detail
        ).toContain('mailto:hello@example.com');
    });
});
