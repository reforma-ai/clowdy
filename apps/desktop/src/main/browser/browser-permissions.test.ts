import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
    dialog: { showMessageBox: vi.fn(), showSaveDialogSync: vi.fn() },
}));

import { dialog } from 'electron';

import { registerControlledPage } from './browserControlledPages';
import { installBrowserPermissions } from './browserPermissions';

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
        methods,
        contents,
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
    it('cancels controlled downloads and restores the ordinary save behavior after release', () => {
        const browser = setup();
        const notices: string[] = [];
        const cleanup = registerControlledPage(browser.contents, {
            popup: () => undefined,
            beforeUnload: () => false,
            download: filename => notices.push(filename),
        });
        const listener = browser.methods.on.mock.calls.find(([name]) => name === 'will-download')![1];
        const preventDefault = vi.fn();
        const setSavePath = vi.fn();
        const item = { getFilename: () => 'report.csv', setSavePath };
        vi.mocked(dialog.showSaveDialogSync).mockReset().mockReturnValue('/tmp/report.csv');
        listener({ preventDefault }, item, browser.contents);
        expect({ notices, cancelled: preventDefault.mock.calls.length, saves: setSavePath.mock.calls }).toEqual({
            notices: ['report.csv'],
            cancelled: 1,
            saves: [],
        });
        cleanup();
        listener({ preventDefault }, item, browser.contents);
        expect(setSavePath).toHaveBeenCalledWith('/tmp/report.csv');
    });

    it('saves a download without the dialog when the downloads say so', () => {
        const methods = {
            setPermissionCheckHandler: vi.fn(),
            setPermissionRequestHandler: vi.fn(),
            setDevicePermissionHandler: vi.fn(),
            setDisplayMediaRequestHandler: vi.fn(),
            on: vi.fn(),
        };
        const window = { isDestroyed: () => false } as BaseWindow;
        const save = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
        installBrowserPermissions(methods as unknown as Session, () => window, { save } as never);
        const listener = methods.on.mock.calls.find(([name]) => name === 'will-download')![1];
        const preventDefault = vi.fn();
        const item = { getFilename: () => 'report.csv', setSavePath: vi.fn() };
        vi.mocked(dialog.showSaveDialogSync).mockReset().mockReturnValue('/tmp/asked.csv');

        listener({ preventDefault }, item, { id: 1 });
        expect(dialog.showSaveDialogSync).not.toHaveBeenCalled();
        expect(item.setSavePath).not.toHaveBeenCalled();

        listener({ preventDefault }, item, { id: 1 });
        expect(item.setSavePath).toHaveBeenCalledExactlyOnceWith('/tmp/asked.csv');
        expect(save).toHaveBeenCalledWith(item, window);
    });

    it('keeps a newer page registration when an earlier lease cleans up', () => {
        const browser = setup();
        const notices: string[] = [];
        const callbacks = (name: string) => ({
            popup: () => undefined,
            beforeUnload: () => false,
            download: () => notices.push(name),
        });
        const oldCleanup = registerControlledPage(browser.contents, callbacks('old'));
        const cleanup = registerControlledPage(browser.contents, callbacks('new'));
        oldCleanup();
        const listener = browser.methods.on.mock.calls.find(([name]) => name === 'will-download')![1];
        const preventDefault = vi.fn();
        listener({ preventDefault }, { getFilename: () => 'file' }, browser.contents);
        expect({ notices, cancelled: preventDefault.mock.calls.length }).toEqual({ notices: ['new'], cancelled: 1 });
        cleanup();
    });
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
