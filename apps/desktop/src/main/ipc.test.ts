import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserWindow, dialog, Notification, screen, shell, systemPreferences } from 'electron';
import { describe, expect, test, vi } from 'vitest';

import { IPC_CHANNELS, TEST_NOTIFICATION_ID } from '../shared/bridge';
import { registerIpc } from './ipc';

vi.mock('electron', async () => {
    const { EventEmitter } = await import('node:events');
    class FakeNotification extends EventEmitter {
        static isSupported() {
            return true;
        }
        constructor(readonly options: unknown) {
            super();
        }
        show() {}
    }
    return {
        app: { getPath: vi.fn(() => '/app-data') },
        BrowserWindow: { fromWebContents: vi.fn() },
        dialog: {},
        Notification: FakeNotification,
        screen: { getCursorScreenPoint: vi.fn() },
        shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
        systemPreferences: { getMediaAccessStatus: vi.fn(), isTrustedAccessibilityClient: vi.fn() },
    };
});

const TRUSTED = 'http://127.0.0.1:5273';
const ADDRESS = { url: 'http://127.0.0.1:51000', token: 'secret' };

type Listener = (event: { sender: unknown; senderFrame: unknown; returnValue?: unknown }, ...args: unknown[]) => void;

type Handler = (event: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => unknown;

const STATUS = { shell: '0.1.2', bundle: 250, ready: null, daemonWaiting: false };

/** Registers the IPC handlers on a fake `ipcMain`. */
function register(actions: Partial<Parameters<typeof registerIpc>[2]> = {}) {
    const listeners = new Map<string, Listener>();
    const handlers = new Map<string, Handler>();

    registerIpc(
        {
            handle: (channel: string, handler: Handler) => void handlers.set(channel, handler),
            on: (channel: string, listener: Listener) => void listeners.set(channel, listener),
        } as never,
        TRUSTED,
        {
            setThemeSource: vi.fn(),
            getDaemon: async () => undefined,
            ready: async () => undefined,
            restartToUpdate: vi.fn(),
            getUpdateStatus: () => STATUS,
            replaceDaemon: async () => undefined,
            listOpenApps: async () => ({ editors: [], terminals: [], fileManagers: [] }),
            openPath: async () => undefined,
            readClipboardFiles: async () => [],
            writeClipboardFiles: async () => undefined,
            pasteClipboardFiles: async () => undefined,
            ...actions,
        }
    );

    return { listeners, handlers };
}

/** The listener of the synchronous daemon call. */
function setup(getDaemon: () => Promise<typeof ADDRESS | undefined>) {
    return register({ getDaemon }).listeners.get(IPC_CHANNELS.getDaemon) as Listener;
}

/** The event of a call from `frame`; the page's top-level frame is `mainFrame`. */
function callFrom(frame: { url: string } | null, mainFrame: unknown = frame) {
    return { sender: { mainFrame }, senderFrame: frame } as Parameters<Listener>[0];
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('asks for local folder removal with Trash unchecked and saves nothing on cancel', async () => {
    const folders = [
        { id: 'main', path: '/work/main' },
        { id: 'folder', path: '/work/folder' },
    ];
    const read = vi.fn(async () => Response.json({ projects: [{ id: 'space', folders }] }));
    const window = { isFocused: () => true };
    const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: true }));
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(window as never);
    Object.assign(dialog, { showMessageBox });
    vi.stubGlobal('fetch', read);
    try {
        const handler = register({ getDaemon: async () => ADDRESS }).handlers.get(IPC_CHANNELS.trashSpaceFolders)!;
        const result = await handler(callFrom({ url: `${TRUSTED}/` }), {
            projectId: 'space',
            expectedFolders: folders,
            folders: [{ id: 'main' }],
        });

        expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(
            window,
            expect.objectContaining({
                checkboxChecked: false,
                checkboxLabel: 'Move the folder to Trash',
                detail: expect.stringContaining('/work/folder'),
            })
        );
        expect(result).toEqual({ canceled: true });
        expect(read).toHaveBeenCalledTimes(1);
    } finally {
        vi.unstubAllGlobals();
    }
});

test('the space deletion confirmation names the folders for Trash and the folders kept on disk', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'clowdy-delete-space-')));
    const folders = [
        { id: 'main', path: join(directory, 'main') },
        { id: 'shared', path: join(directory, 'shared') },
    ];
    const window = { isFocused: () => true };
    const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }));
    const read = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ projects: [{ id: 'space', name: 'Space', folders }] }))
        .mockResolvedValueOnce(Response.json({ folderIds: ['main'] }))
        .mockResolvedValueOnce(Response.json({ isRepository: false }));
    try {
        await Promise.all(folders.map(folder => mkdir(folder.path)));
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(window as never);
        Object.assign(dialog, { showMessageBox });
        vi.stubGlobal('fetch', read);
        const handler = register({ getDaemon: async () => ADDRESS }).handlers.get(IPC_CHANNELS.removeSpaceWithTrash)!;
        const result = await handler(callFrom({ url: `${TRUSTED}/` }), {
            projectId: 'space',
            expectedFolders: folders,
        });

        expect(showMessageBox).toHaveBeenCalledExactlyOnceWith(
            window,
            expect.objectContaining({
                buttons: ['Cancel', 'Remove space'],
                checkboxChecked: false,
                detail: expect.stringContaining(
                    `Folders eligible for Trash\n${folders[0].path}\n\nFolders excluded from Trash\n${folders[1].path}`
                ),
            })
        );
        expect(result).toEqual({ canceled: true });
    } finally {
        vi.unstubAllGlobals();
        await rm(directory, { recursive: true, force: true });
    }
});

describe('daemon communication diagnostics', () => {
    test('logs safe delayed categories once and reports recovery', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        try {
            const listener = register().listeners.get(IPC_CHANNELS.communicationStatus)!;
            const event = callFrom({ url: `${TRUSTED}/` });
            const request = {
                kind: 'attachment',
                method: 'POST',
                operation: 'upload',
                phase: 'body',
                elapsedMs: 12000,
                background: false,
            };
            const status = { requests: [request], unavailableWatches: 1 };
            listener(event, status);
            listener(event, status);
            listener(event, { requests: [], unavailableWatches: 0, resolved: [{ ...request, outcome: 'failed' }] });
            expect(warn).toHaveBeenCalledTimes(2);
            expect(warn.mock.calls.map(call => call[0]).join(' ')).toContain('POST upload');
            expect(warn.mock.calls.map(call => call[0]).join(' ')).toContain('12.0s');
            expect(warn.mock.calls.map(call => call[0]).join(' ')).toContain('File watches unavailable');
            expect(info.mock.calls.map(call => call[0]).join(' ')).toContain('failed');
            expect(info.mock.calls.map(call => call[0]).join(' ')).toContain('recovered');
        } finally {
            warn.mockRestore();
            info.mockRestore();
        }
    });

    test('does not print untrusted sender input or unsafe diagnostic values', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const listener = register().listeners.get(IPC_CHANNELS.communicationStatus)!;
            listener(callFrom({ url: 'https://example.com/' }), {
                requests: [
                    {
                        kind: 'message',
                        method: 'POST',
                        operation: 'command',
                        phase: 'body',
                        elapsedMs: 10000,
                        background: false,
                    },
                ],
                unavailableWatches: 0,
            });
            listener(callFrom({ url: `${TRUSTED}/` }), {
                requests: [
                    {
                        kind: 'message',
                        method: 'POST',
                        operation: 'secret-content',
                        phase: 'body',
                        elapsedMs: 10000,
                        background: false,
                    },
                ],
                unavailableWatches: 0,
            });
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    test('omits untrusted extra fields and identifies background operations', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const listener = register().listeners.get(IPC_CHANNELS.communicationStatus)!;
            listener(callFrom({ url: `${TRUSTED}/` }), {
                requests: [
                    {
                        kind: 'attachment',
                        method: 'GET',
                        operation: 'download',
                        phase: 'headers',
                        elapsedMs: 10250,
                        background: true,
                        url: 'token-secret',
                        path: '/private',
                    },
                ],
                unavailableWatches: 0,
            });
            expect(warn).toHaveBeenCalledTimes(1);
            const line = String(warn.mock.calls[0]![0]);
            expect(line).toContain('GET download (attachment, background, headers, 10.3s)');
            expect(line).not.toContain('secret');
            expect(line).not.toContain('private');
        } finally {
            warn.mockRestore();
        }
    });
});

describe('the daemon address for the preload', () => {
    test("is answered to the app's own top-level frame, possibly after the daemon is found", async () => {
        const listener = setup(async () => ADDRESS);
        const event = callFrom({ url: `${TRUSTED}/` });

        listener(event);

        // The renderer waits for `returnValue`, so it may be set later.
        expect(event.returnValue).toBeUndefined();

        await settle();

        expect(event.returnValue).toEqual(ADDRESS);
    });

    test('is `null` when no daemon answers, or looking for it fails', async () => {
        for (const getDaemon of [async () => undefined, () => Promise.reject(new Error('boom'))]) {
            const event = callFrom({ url: `${TRUSTED}/` });

            setup(getDaemon)(event);
            await settle();

            expect(event.returnValue).toBeNull();
        }
    });

    test('is `null` at once for a page of another origin', () => {
        const getDaemon = vi.fn(async () => ADDRESS);
        const event = callFrom({ url: 'https://example.com/' });

        setup(getDaemon)(event);

        expect(event.returnValue).toBeNull();
        expect(getDaemon).not.toHaveBeenCalled();
    });

    test('is `null` at once for a frame that is not the top-level one, and for a frame that is gone', () => {
        const getDaemon = vi.fn(async () => ADDRESS);
        const listener = setup(getDaemon);
        const nested = callFrom({ url: `${TRUSTED}/` }, { url: `${TRUSTED}/` });
        const gone = callFrom(null);

        listener(nested);
        listener(gone);

        expect(nested.returnValue).toBeNull();
        expect(gone.returnValue).toBeNull();
        expect(getDaemon).not.toHaveBeenCalled();
    });
});

describe('resolveDaemon', () => {
    test('resolves a requested daemonId and rejects invalid daemon identifiers or untrusted frames', async () => {
        const getDaemon = vi.fn(async (daemonId?: string) =>
            daemonId ? { daemonId, url: 'http://127.0.0.1:4100', token: 'tok' } : ADDRESS
        );
        const handler = register({ getDaemon }).handlers.get(IPC_CHANNELS.resolveDaemon)! as (
            event: unknown,
            daemonId: unknown
        ) => Promise<unknown>;
        expect(await handler(callFrom({ url: `${TRUSTED}/` }), 'enrolled:c1:m1')).toEqual({
            daemonId: 'enrolled:c1:m1',
            url: 'http://127.0.0.1:4100',
            token: 'tok',
        });
        await expect(handler(callFrom({ url: `${TRUSTED}/` }), '../bad')).rejects.toThrow('Invalid daemon identifier');
        await expect(handler(callFrom({ url: 'https://evil.test/' }), 'local')).rejects.toThrow('Untrusted sender');
    });
});

describe('title bar pointer', () => {
    test('returns coordinates only within the focused window title bar and rejects untrusted frames', () => {
        const handler = register().handlers.get(IPC_CHANNELS.titlePointer)!;
        const window = {
            isFocused: () => true,
            isVisible: () => true,
            getContentBounds: () => ({ x: 100, y: 200, width: 800, height: 600 }),
        };
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
        vi.mocked(screen.getCursorScreenPoint).mockReturnValue({ x: 140, y: 215 });
        expect(handler(callFrom({ url: `${TRUSTED}/` }))).toEqual({ x: 40, y: 15 });
        vi.mocked(screen.getCursorScreenPoint).mockReturnValue({ x: 140, y: 250 });
        expect(handler(callFrom({ url: `${TRUSTED}/` }))).toBeNull();
        expect(() => handler(callFrom({ url: 'https://example.com/' }))).toThrow('Untrusted sender');
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ ...window, isFocused: () => false } as never);
        expect(handler(callFrom({ url: `${TRUSTED}/` }))).toBeNull();
    });
});

describe('the folder dialog', () => {
    /** The handler of the folder dialog. */
    function chooser() {
        return register().handlers.get(IPC_CHANNELS.chooseDirectories)! as (event: unknown) => Promise<unknown>;
    }

    test('opens over the window that asked with several folders selectable, and answers every folder chosen, or none on cancel', async () => {
        const window = { id: 1 };
        const showOpenDialog = vi
            .fn()
            .mockResolvedValueOnce({ canceled: false, filePaths: ['/Users/dev/web', '/Users/dev/api'] })
            .mockResolvedValueOnce({ canceled: true, filePaths: [] });

        Object.assign(BrowserWindow, { fromWebContents: () => window });
        Object.assign(dialog, { showOpenDialog });

        const choose = chooser();

        expect(await choose(callFrom({ url: `${TRUSTED}/` }))).toEqual(['/Users/dev/web', '/Users/dev/api']);
        expect(showOpenDialog).toHaveBeenCalledWith(window, {
            properties: ['openDirectory', 'createDirectory', 'multiSelections'],
        });
        expect(await choose(callFrom({ url: `${TRUSTED}/` }))).toEqual([]);
    });

    test('refuses a page of another origin', async () => {
        await expect(chooser()(callFrom({ url: 'https://example.com/' }))).rejects.toThrow('Untrusted sender');
    });
});

describe('system access', () => {
    test('does not infer denial from an ungranted macOS screen check', () => {
        const platform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        try {
            vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('denied');
            vi.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(false);
            const status = register().handlers.get(IPC_CHANNELS.systemAccessStatus)!;
            expect(status(callFrom({ url: `${TRUSTED}/` }))).toEqual({
                accessibility: 'unknown',
                screen: 'unknown',
                microphone: 'denied',
            });
            expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(false);
            expect(() => status(callFrom({ url: 'https://example.com/' }))).toThrow('Untrusted sender');
        } finally {
            Object.defineProperty(process, 'platform', { value: platform });
        }
    });

    test('only opens known settings panes for trusted callers', async () => {
        const platform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        try {
            const open = register().handlers.get(IPC_CHANNELS.systemAccessOpen)!;
            await open(callFrom({ url: `${TRUSTED}/` }), 'microphone');
            expect(shell.openExternal).toHaveBeenCalledWith(
                'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
            );
            await open(callFrom({ url: `${TRUSTED}/` }), 'disk');
            expect(shell.openExternal).toHaveBeenCalledWith(
                'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'
            );
            await expect(
                open(callFrom({ url: `${TRUSTED}/` }), 'https://example.com') as Promise<unknown>
            ).rejects.toThrow('Invalid system access');
            await expect(open(callFrom({ url: 'https://example.com/' }), 'disk') as Promise<unknown>).rejects.toThrow(
                'Untrusted sender'
            );
        } finally {
            Object.defineProperty(process, 'platform', { value: platform });
        }
    });
});

describe('system notifications', () => {
    test('shows a silent notification and opens its chat when selected', () => {
        const showNotification = vi.spyOn(Notification.prototype, 'show');
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const window = {
            isDestroyed: () => false,
            isMinimized: () => true,
            restore: vi.fn(),
            show: vi.fn(),
            focus: vi.fn(),
        };
        Object.assign(BrowserWindow, { fromWebContents: () => window });
        const frame = { url: `${TRUSTED}/` };
        const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => `${TRUSTED}/`, send: vi.fn() };

        show({ sender, senderFrame: frame }, { title: 'Chat', body: 'Finished', projectId: 'p1', chatId: 'c1' });
        const notification = showNotification.mock.instances.at(-1)!;
        expect((notification as unknown as { options: unknown }).options).toEqual({
            title: 'Chat',
            body: 'Finished',
            silent: true,
        });
        (notification as { emit: (event: string) => boolean }).emit('click');
        expect(window.restore).toHaveBeenCalledOnce();
        expect(window.show).toHaveBeenCalledOnce();
        expect(window.focus).toHaveBeenCalledOnce();
        expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.notificationClicked, { projectId: 'p1', chatId: 'c1' });
        showNotification.mockRestore();
    });

    test('a test notification focuses the window without navigating', () => {
        const spy = vi.spyOn(Notification.prototype, 'show');
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const window = { isDestroyed: () => false, isMinimized: () => false, show: vi.fn(), focus: vi.fn() };
        Object.assign(BrowserWindow, { fromWebContents: () => window });
        const frame = { url: `${TRUSTED}/` };
        const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => `${TRUSTED}/`, send: vi.fn() };
        show(
            { sender, senderFrame: frame },
            { title: 'Clowdy', body: 'Test', projectId: TEST_NOTIFICATION_ID, chatId: TEST_NOTIFICATION_ID }
        );
        (spy.mock.instances.at(-1)! as { emit: (event: string) => boolean }).emit('click');
        expect(window.focus).toHaveBeenCalledOnce();
        expect(sender.send).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    test('rejects untrusted pages, invalid payloads and unsupported systems', () => {
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const valid = { title: 'Chat', body: 'Finished', projectId: 'p1', chatId: 'c1' };
        expect(() => show(callFrom({ url: 'https://example.com/' }), valid)).toThrow('Untrusted sender');
        expect(() => show(callFrom({ url: `${TRUSTED}/` }), { ...valid, chatId: '' })).toThrow('Invalid notification');
        expect(() => show(callFrom({ url: `${TRUSTED}/` }), { ...valid, kind: 'unknown' })).toThrow(
            'Invalid notification'
        );
        expect(() => show(callFrom({ url: `${TRUSTED}/` }), { ...valid, title: 'x'.repeat(513) })).toThrow(
            'Invalid notification'
        );
        const supported = vi.spyOn(Notification, 'isSupported').mockReturnValue(false);
        expect(() => show(callFrom({ url: `${TRUSTED}/` }), valid)).toThrow('Notifications unavailable');
        supported.mockRestore();
    });

    test('reports an operating system failure to the trusted page', () => {
        const showNotification = vi.spyOn(Notification.prototype, 'show');
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const frame = { url: `${TRUSTED}/` };
        const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => `${TRUSTED}/`, send: vi.fn() };
        show(
            { sender, senderFrame: frame },
            { title: 'Chat', body: 'Finished', projectId: 'p1', chatId: 'c1', kind: 'completion' }
        );
        (showNotification.mock.instances.at(-1)! as { emit: (event: string) => boolean }).emit('failed');
        expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.notificationFailed, {
            title: 'Chat',
            body: 'Finished',
            kind: 'completion',
            projectId: 'p1',
            chatId: 'c1',
        });
        showNotification.mockRestore();
    });

    test('identifies an asynchronously failed test notification', () => {
        const spy = vi.spyOn(Notification.prototype, 'show');
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const frame = { url: `${TRUSTED}/` };
        const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => `${TRUSTED}/`, send: vi.fn() };
        show(
            { sender, senderFrame: frame },
            { title: 'Clowdy', body: 'Test', projectId: TEST_NOTIFICATION_ID, chatId: TEST_NOTIFICATION_ID }
        );
        (spy.mock.instances.at(-1)! as { emit: (event: string) => boolean }).emit('failed');
        expect(sender.send).toHaveBeenCalledOnce();
        expect(sender.send).toHaveBeenCalledWith(
            IPC_CHANNELS.notificationFailed,
            expect.objectContaining({ projectId: TEST_NOTIFICATION_ID, chatId: TEST_NOTIFICATION_ID })
        );
        spy.mockRestore();
    });

    test('reports a synchronous notification failure only once when show also throws', () => {
        const showNotification = vi.spyOn(Notification.prototype, 'show').mockImplementation(function (
            this: Notification
        ) {
            (this as unknown as { emit: (event: string) => boolean }).emit('failed');
            throw new Error('unavailable');
        });
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const frame = { url: `${TRUSTED}/` };
        const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => `${TRUSTED}/`, send: vi.fn() };
        show({ sender, senderFrame: frame }, { title: 'Chat', body: 'Finished', projectId: 'p1', chatId: 'c1' });
        expect(sender.send).toHaveBeenCalledOnce();
        expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.notificationFailed, {
            title: 'Chat',
            body: 'Finished',
            projectId: 'p1',
            chatId: 'c1',
        });
        showNotification.mockRestore();
    });

    test('does not navigate a window which has moved away from the trusted page', () => {
        const showNotification = vi.spyOn(Notification.prototype, 'show');
        const show = register().handlers.get(IPC_CHANNELS.showNotification)!;
        const frame = { url: `${TRUSTED}/` };
        const sender = {
            mainFrame: frame,
            isDestroyed: () => false,
            getURL: () => 'https://example.com/',
            send: vi.fn(),
        };
        show({ sender, senderFrame: frame }, { title: 'Chat', body: 'Finished', projectId: 'p1', chatId: 'c1' });
        (showNotification.mock.instances.at(-1)! as { emit: (event: string) => boolean }).emit('click');
        expect(sender.send).not.toHaveBeenCalled();
        showNotification.mockRestore();
    });
});

describe('the Markdown save dialog', () => {
    test('saves the selected bytes, leaves files alone on cancel, and propagates write errors', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'clowdy-save-'));
        try {
            const path = join(dir, 'chat.md');
            const showSaveDialog = vi
                .fn()
                .mockResolvedValueOnce({ canceled: false, filePath: path })
                .mockResolvedValueOnce({ canceled: true })
                .mockResolvedValueOnce({ canceled: false, filePath: dir });
            Object.assign(BrowserWindow, { fromWebContents: () => null });
            Object.assign(dialog, { showSaveDialog });
            const save = register().handlers.get(IPC_CHANNELS.saveMarkdown)!;
            const event = callFrom({ url: `${TRUSTED}/` });
            expect(await save(event, 'chat.md', 'Hello 世界\n')).toBe(true);
            expect(await readFile(path, 'utf8')).toBe('Hello 世界\n');
            expect(await save(event, 'chat.md', 'Different')).toBe(false);
            expect(await readFile(path, 'utf8')).toBe('Hello 世界\n');
            await expect(save(event, 'chat.md', 'Different')).rejects.toThrow();
            await expect(save(callFrom({ url: 'https://example.com/' }), 'chat.md', 'text')).rejects.toThrow(
                'Untrusted sender'
            );
            await expect(save(event, '../chat.md', 'text')).rejects.toThrow('Invalid Markdown file');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});

describe('find in page', () => {
    interface Found {
        requestId: number;
        matches: number;
        activeMatchOrdinal: number;
        selectionArea?: { x: number; y: number; width: number; height: number };
        finalUpdate: boolean;
    }

    function contents() {
        const listeners = new Set<(event: unknown, result: Found) => void>();
        const target = {
            mainFrame: null as { url: string } | null,
            findInPage: vi.fn(() => 7),
            stopFindInPage: vi.fn(),
            on: (_event: string, listener: (event: unknown, result: Found) => void) => void listeners.add(listener),
            removeListener: (_event: string, listener: (event: unknown, result: Found) => void) =>
                void listeners.delete(listener),
            emit(result: Found) {
                for (const listener of listeners) listener({}, result);
            },
        };

        return target;
    }

    function eventFor(target: ReturnType<typeof contents>, url: string) {
        const frame = { url };

        target.mainFrame = frame;

        return { sender: target, senderFrame: frame };
    }

    test('answers with the match count once Chromium finishes, and clears the highlights', async () => {
        const { handlers } = register();
        const target = contents();
        const event = eventFor(target, `${TRUSTED}/`);
        const pending = handlers.get(IPC_CHANNELS.findInPage)!(event, 'booking', { forward: false, findNext: true });

        expect(target.findInPage).toHaveBeenCalledWith('booking', { forward: false, findNext: true });

        target.emit({ requestId: 7, matches: 1, activeMatchOrdinal: 0, finalUpdate: false });
        target.emit({
            requestId: 7,
            matches: 4,
            activeMatchOrdinal: 2,
            selectionArea: { x: 8, y: 12, width: 40, height: 16 },
            finalUpdate: true,
        });

        await expect(pending).resolves.toEqual({
            matches: 4,
            activeMatchOrdinal: 2,
            selectionArea: { x: 8, y: 12, width: 40, height: 16 },
        });

        await handlers.get(IPC_CHANNELS.stopFind)!(event);

        expect(target.stopFindInPage).toHaveBeenCalledWith('clearSelection');
    });

    test('refuses an empty query, bad options, and a page of another origin', async () => {
        const { handlers } = register();
        const target = contents();
        const find = handlers.get(IPC_CHANNELS.findInPage)!;

        expect(() => find(eventFor(target, `${TRUSTED}/`), '', { forward: true, findNext: true })).toThrow(
            'Empty find'
        );
        expect(() => find(eventFor(target, `${TRUSTED}/`), 'booking', { forward: true })).toThrow('Bad find options');
        expect(() =>
            find(eventFor(target, 'https://example.com/'), 'booking', { forward: true, findNext: true })
        ).toThrow('Untrusted sender');
        expect(target.findInPage).not.toHaveBeenCalled();
        expect(() => handlers.get(IPC_CHANNELS.stopFind)!(eventFor(target, 'https://example.com/'))).toThrow(
            'Untrusted sender'
        );
    });
});

describe('OTA updates', () => {
    test("the app's own page can say it is ready and restart into an update", async () => {
        const ready = vi.fn(async () => true);
        const restartToUpdate = vi.fn();
        const { handlers } = register({ ready, restartToUpdate });
        const event = callFrom({ url: `${TRUSTED}/` });

        await expect(handlers.get(IPC_CHANNELS.ready)!(event)).resolves.toBe(true);
        await handlers.get(IPC_CHANNELS.restartToUpdate)!(event);

        expect(ready).toHaveBeenCalledOnce();
        expect(restartToUpdate).toHaveBeenCalledOnce();
    });

    test('another page can do neither', async () => {
        const ready = vi.fn(async () => undefined);
        const restartToUpdate = vi.fn();
        const { handlers } = register({ ready, restartToUpdate });
        const event = callFrom({ url: 'https://example.com/' });

        await expect(async () => handlers.get(IPC_CHANNELS.ready)!(event)).rejects.toThrow('Untrusted sender');
        expect(() => handlers.get(IPC_CHANNELS.restartToUpdate)!(event)).toThrow('Untrusted sender');
        expect(ready).not.toHaveBeenCalled();
        expect(restartToUpdate).not.toHaveBeenCalled();
    });
});

describe('update status', () => {
    test("the app's own page can read the status and replace an old daemon", async () => {
        const status = { ...STATUS, ready: 251, daemonWaiting: true };
        const replaceDaemon = vi.fn(async () => undefined);
        const { handlers } = register({ getUpdateStatus: () => status, replaceDaemon });
        const event = callFrom({ url: `${TRUSTED}/` });

        expect(await handlers.get(IPC_CHANNELS.getUpdateStatus)!(event)).toEqual(status);

        await handlers.get(IPC_CHANNELS.replaceDaemon)!(event);

        expect(replaceDaemon).toHaveBeenCalledOnce();
    });

    test('another page can do neither', async () => {
        const getUpdateStatus = vi.fn(() => STATUS);
        const replaceDaemon = vi.fn(async () => undefined);
        const { handlers } = register({ getUpdateStatus, replaceDaemon });
        const event = callFrom({ url: 'https://example.com/' });

        expect(() => handlers.get(IPC_CHANNELS.getUpdateStatus)!(event)).toThrow('Untrusted sender');
        await expect(async () => handlers.get(IPC_CHANNELS.replaceDaemon)!(event)).rejects.toThrow('Untrusted sender');
        expect(getUpdateStatus).not.toHaveBeenCalled();
        expect(replaceDaemon).not.toHaveBeenCalled();
    });
});

describe('opening a folder in a program', () => {
    test("the app's own page can ask what the computer has and open a folder, and what it sends is handed on as it is", async () => {
        const apps = {
            editors: [{ id: 'cursor', name: 'Cursor' }],
            terminals: [{ id: 'terminal', name: 'Terminal' }],
            fileManagers: [{ id: 'finder', name: 'Finder' }],
        };
        const listOpenApps = vi.fn(async () => apps);
        const openPath = vi.fn(async () => undefined);
        const { handlers } = register({ listOpenApps, openPath });
        const event = callFrom({ url: `${TRUSTED}/` });

        expect(await handlers.get(IPC_CHANNELS.openApps)!(event)).toEqual(apps);

        await handlers.get(IPC_CHANNELS.openPath)!(event, '/Users/dev/web', { kind: 'editor', id: 'cursor' });

        expect(openPath).toHaveBeenCalledWith('/Users/dev/web', { kind: 'editor', id: 'cursor' });
    });

    test('another page can do neither', async () => {
        const listOpenApps = vi.fn(async () => ({ editors: [], terminals: [], fileManagers: [] }));
        const openPath = vi.fn(async () => undefined);
        const { handlers } = register({ listOpenApps, openPath });
        const event = callFrom({ url: 'https://example.com/' });

        expect(() => handlers.get(IPC_CHANNELS.openApps)!(event)).toThrow('Untrusted sender');
        expect(() =>
            handlers.get(IPC_CHANNELS.openPath)!(event, '/Users/dev/web', { kind: 'editor', id: 'cursor' })
        ).toThrow('Untrusted sender');
        expect(listOpenApps).not.toHaveBeenCalled();
        expect(openPath).not.toHaveBeenCalled();
    });
});

describe('the files on the clipboard', () => {
    test("the app's own page can read them, put some there and paste them, and what it sends is handed on as it is", async () => {
        const files = [{ path: '/Users/dev/a.txt', name: 'a.txt', kind: 'file' as const }];
        const readClipboardFiles = vi.fn(async () => files);
        const writeClipboardFiles = vi.fn(async () => undefined);
        const pasteClipboardFiles = vi.fn(async () => undefined);
        const { handlers } = register({ readClipboardFiles, writeClipboardFiles, pasteClipboardFiles });
        const event = callFrom({ url: `${TRUSTED}/` });

        expect(await handlers.get(IPC_CHANNELS.clipboardFiles)!(event)).toEqual(files);

        await handlers.get(IPC_CHANNELS.copyFiles)!(event, ['/Users/dev/a.txt']);
        await handlers.get(IPC_CHANNELS.pasteFiles)!(event, '/Users/dev/out', [
            { path: '/Users/dev/a.txt', name: 'a.txt' },
        ]);

        expect(writeClipboardFiles).toHaveBeenCalledWith(['/Users/dev/a.txt']);
        expect(pasteClipboardFiles).toHaveBeenCalledWith('/Users/dev/out', [
            { path: '/Users/dev/a.txt', name: 'a.txt' },
        ]);
    });

    test('another page can do none of it', () => {
        const readClipboardFiles = vi.fn(async () => []);
        const writeClipboardFiles = vi.fn(async () => undefined);
        const pasteClipboardFiles = vi.fn(async () => undefined);
        const { handlers } = register({ readClipboardFiles, writeClipboardFiles, pasteClipboardFiles });
        const event = callFrom({ url: 'https://example.com/' });

        expect(() => handlers.get(IPC_CHANNELS.clipboardFiles)!(event)).toThrow('Untrusted sender');
        expect(() => handlers.get(IPC_CHANNELS.copyFiles)!(event, ['/Users/dev/a.txt'])).toThrow('Untrusted sender');
        expect(() => handlers.get(IPC_CHANNELS.pasteFiles)!(event, '/Users/dev/out', [])).toThrow('Untrusted sender');

        expect(readClipboardFiles).not.toHaveBeenCalled();
        expect(writeClipboardFiles).not.toHaveBeenCalled();
        expect(pasteClipboardFiles).not.toHaveBeenCalled();
    });
});

test('retired Direct IPC channels are not registered', () => {
    const { handlers } = register();
    expect([...handlers.keys()].filter(name => /localDirect|local-direct/.test(name))).toEqual([]);
});

describe('locale IPC validation', () => {
    test('rejects untrusted senders before validating locale input', () => {
        const handler = register().handlers.get(IPC_CHANNELS.setLocale)!;
        expect(() => handler(callFrom({ url: 'https://evil.test/' }), { locale: 'ru' })).toThrow('Untrusted sender');
    });
    test('rejects unsupported choices from a trusted frame', () => {
        const handler = register().handlers.get(IPC_CHANNELS.setLocale)!;
        expect(() => handler(callFrom({ url: `${TRUSTED}/` }), 'fr')).toThrow('Invalid locale choice');
    });
});
