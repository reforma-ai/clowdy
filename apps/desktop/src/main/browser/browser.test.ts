import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
    browserAddress,
    canOpenExternally,
    externalBrowserUrl,
    externalFileUrl,
    fileUrl,
    isBrowsableFile,
    isWebPage,
    localFileUrl,
} from '../../shared/browser';
import { browserUrl, browserUserAgent, browserUserUrl, openTabExternally } from './browserAddressPolicy';
import { parseBrowserCommand } from './browserCommands';

import type { ExternalOpener } from './browserAddressPolicy';

describe('browser command boundary', () => {
    it('accepts web addresses and refuses privileged URLs and embedded credentials', () => {
        expect([
            browserUrl('http://localhost:3000/'),
            browserUrl('https://example.com/path'),
            browserUrl('file:///etc/passwd'),
            browserUrl('javascript:alert(1)'),
            browserUrl('blob:https://example.com/fixture'),
            browserUrl('blob:app://clowdy/fixture'),
            browserUrl('https://user:secret@example.com/'),
        ]).toEqual([
            'http://localhost:3000/',
            'https://example.com/path',
            null,
            null,
            'blob:https://example.com/fixture',
            null,
            null,
        ]);
    });

    it('keeps a file of this computer for the person to open, and out of every page, link and agent', () => {
        // Pages, links and popups are held to `browserUrl`; only the app window's own commands use `browserUserUrl`.
        expect(browserUrl('file:///Users/dev/page.html')).toBeNull();
        expect(
            [
                'file:///Users/dev/my%20page.html',
                'file://localhost/Users/dev/page.html',
                'file://nas/share/page.html',
                'file://user:secret@/Users/dev/page.html',
                'https://example.com/',
                'javascript:alert(1)',
            ].map(browserUserUrl)
        ).toEqual([
            'file:///Users/dev/my%20page.html',
            'file:///Users/dev/page.html',
            null,
            null,
            'https://example.com/',
            null,
        ]);
        expect(parseBrowserCommand({ type: 'new', url: 'file:///Users/dev/page.html' }, 1000, 800)).toEqual({
            type: 'new',
            url: 'file:///Users/dev/page.html',
        });
        expect(parseBrowserCommand({ type: 'navigate', url: 'file:///Users/dev/page.html' }, 1000, 800)).toEqual({
            type: 'navigate',
            url: 'file:///Users/dev/page.html',
        });
        expect(() => parseBrowserCommand({ type: 'navigate', url: 'file://nas/share/page.html' }, 1000, 800)).toThrow();
    });

    it('takes the space the window shows, or none, and refuses anything else', () => {
        expect(parseBrowserCommand({ type: 'space', space: 'prj_a' }, 1000, 800)).toEqual({
            type: 'space',
            space: 'prj_a',
        });
        expect(parseBrowserCommand({ type: 'space', space: null }, 1000, 800)).toEqual({ type: 'space', space: null });
        for (const space of ['', 7, undefined, 'x'.repeat(129)])
            expect(() => parseBrowserCommand({ type: 'space', space }, 1000, 800)).toThrow();
    });

    it('takes the page menu’s commands, with their defaults, and refuses what does not fit them', () => {
        for (const step of ['in', 'out', 'reset'])
            expect(parseBrowserCommand({ type: 'zoom', step }, 1000, 800)).toEqual({ type: 'zoom', step });
        for (const type of ['openFind', 'stopFind', 'print'])
            expect(parseBrowserCommand({ type, extra: 'ignored' }, 1000, 800)).toEqual({ type });
        // A search goes forward and begins anew unless it says otherwise.
        expect(parseBrowserCommand({ type: 'find', text: 'needle' }, 1000, 800)).toEqual({
            type: 'find',
            text: 'needle',
            forward: true,
            findNext: false,
        });
        expect(
            parseBrowserCommand({ type: 'find', text: 'needle', forward: false, findNext: true }, 1000, 800)
        ).toEqual({ type: 'find', text: 'needle', forward: false, findNext: true });
        // An empty text is a search that was cleared, and it is the main process that clears the page.
        expect(parseBrowserCommand({ type: 'find', text: '' }, 1000, 800)).toMatchObject({ text: '' });
        for (const step of ['', 'IN', 'up', 100, undefined])
            expect(() => parseBrowserCommand({ type: 'zoom', step }, 1000, 800)).toThrow();
        expect(() => parseBrowserCommand({ type: 'zoom', percent: 150 }, 1000, 800)).toThrow();
        for (const bad of [
            { text: 7 },
            { text: undefined },
            { text: 'x'.repeat(1025) },
            { text: 'a', forward: 'yes' },
            { text: 'a', findNext: 1 },
        ])
            expect(() => parseBrowserCommand({ type: 'find', ...bad }, 1000, 800)).toThrow();
    });

    it('takes the size a page is drawn at, or none for Auto, and refuses what is not a size', () => {
        const phone = { width: 402, height: 874, mobile: true, deviceScaleFactor: 3, device: 'iphone-18-pro' };
        expect(parseBrowserCommand({ type: 'viewport', viewport: phone }, 1000, 800)).toEqual({
            type: 'viewport',
            viewport: phone,
        });
        expect(parseBrowserCommand({ type: 'viewport', viewport: null }, 1000, 800)).toEqual({
            type: 'viewport',
            viewport: null,
        });
        // A custom size names no device, and anything extra is left out of what reaches the page.
        expect(
            parseBrowserCommand(
                { type: 'viewport', viewport: { width: 200, height: 3840, mobile: false, deviceScaleFactor: 1, x: 1 } },
                1000,
                800
            )
        ).toEqual({ type: 'viewport', viewport: { width: 200, height: 3840, mobile: false, deviceScaleFactor: 1 } });
        for (const bad of [
            undefined,
            'phone',
            {},
            { ...phone, width: 199 },
            { ...phone, height: 3841 },
            { ...phone, width: 402.5 },
            { ...phone, width: '402' },
            { ...phone, mobile: 'yes' },
            { ...phone, mobile: undefined },
            { ...phone, deviceScaleFactor: 0 },
            { ...phone, deviceScaleFactor: 5 },
            { ...phone, deviceScaleFactor: Number.NaN },
            { ...phone, device: 'nokia-3310' },
            { ...phone, device: 7 },
        ])
            expect(() => parseBrowserCommand({ type: 'viewport', viewport: bad }, 1000, 800)).toThrow();
    });

    it('refuses a view outside its owning window', () => {
        expect(() =>
            parseBrowserCommand({ type: 'bounds', bounds: { x: 900, y: 0, width: 200, height: 100 } }, 1000, 800)
        ).toThrow();
    });

    it('accepts an in-window view and its removal', () => {
        expect(
            parseBrowserCommand({ type: 'bounds', bounds: { x: 20, y: 30, width: 300, height: 200 } }, 1000, 800)
        ).toEqual({ type: 'bounds', bounds: { x: 20, y: 30, width: 300, height: 200 } });
        expect(parseBrowserCommand({ type: 'bounds', bounds: null }, 1000, 800)).toEqual({
            type: 'bounds',
            bounds: null,
        });
    });

    it('takes a compact preview only for a page that is on screen in the window, and only as a flag', () => {
        const bounds = { x: 840, y: 60, width: 144, height: 90 };
        expect(parseBrowserCommand({ type: 'bounds', bounds, preview: true }, 1000, 800)).toEqual({
            type: 'bounds',
            bounds,
            preview: true,
        });
        // The same checks as for the panel's page: a preview outside the window is refused.
        expect(() =>
            parseBrowserCommand({ type: 'bounds', bounds: { ...bounds, x: 900 }, preview: true }, 1000, 800)
        ).toThrow();
        // A hidden page is no preview, and anything but `true` is not the flag.
        expect(() => parseBrowserCommand({ type: 'bounds', bounds: null, preview: true }, 1000, 800)).toThrow();
        for (const preview of [false, 'true', 1, null])
            expect(() => parseBrowserCommand({ type: 'bounds', bounds, preview }, 1000, 800)).toThrow();
        expect(
            parseBrowserCommand({ type: 'bounds', bounds, preview: true, previewFillWidth: true }, 1000, 800)
        ).toEqual({
            type: 'bounds',
            bounds,
            preview: true,
            previewFillWidth: true,
        });
        expect(() => parseBrowserCommand({ type: 'bounds', bounds, previewFillWidth: true }, 1000, 800)).toThrow();
        expect(() =>
            parseBrowserCommand({ type: 'bounds', bounds: null, preview: true, previewFillWidth: true }, 1000, 800)
        ).toThrow();
        for (const previewFillWidth of [false, 'true', 1, null])
            expect(() =>
                parseBrowserCommand({ type: 'bounds', bounds, preview: true, previewFillWidth }, 1000, 800)
            ).toThrow();
        expect(
            parseBrowserCommand({ type: 'bounds', bounds, preview: true, previewTabId: 'agent-tab' }, 1000, 800)
        ).toEqual({ type: 'bounds', bounds, preview: true, previewTabId: 'agent-tab' });
        expect(() => parseBrowserCommand({ type: 'bounds', bounds, previewTabId: 'agent-tab' }, 1000, 800)).toThrow();
    });

    it('positions and clears the independent preview without changing the panel bounds', () => {
        const bounds = { x: 640, y: 60, width: 144, height: 90 };
        const command = { type: 'previewBounds', bounds, tabId: 'agent-tab', whenUnselected: true };
        expect(parseBrowserCommand(command, 1000, 800)).toEqual(command);
        expect(parseBrowserCommand({ type: 'previewBounds', bounds: null }, 1000, 800)).toEqual({
            type: 'previewBounds',
            bounds: null,
        });
        expect(() => parseBrowserCommand({ ...command, tabId: '' }, 1000, 800)).toThrow();
        expect(() => parseBrowserCommand({ ...command, bounds: { ...bounds, x: 900 } }, 1000, 800)).toThrow();
    });

    it('refuses unrecognized commands', () => {
        expect(() => parseBrowserCommand({ type: 'execute', script: 'alert(1)' }, 1000, 800)).toThrow();
        expect(parseBrowserCommand({ type: 'agentRetry', id: 'tab' }, 1000, 800)).toEqual({
            type: 'agentRetry',
            id: 'tab',
        });
        expect(parseBrowserCommand({ type: 'agentClose', id: 'tab' }, 1000, 800)).toEqual({
            type: 'agentClose',
            id: 'tab',
        });
    });

    it('opens only credential-free web pages in an external browser', () => {
        expect(parseBrowserCommand({ type: 'openExternal', id: 'tab' }, 1000, 800)).toEqual({
            type: 'openExternal',
            id: 'tab',
        });
        expect(
            [
                'https://example.com/path',
                'about:blank',
                'file:///tmp/a',
                'blob:https://example.com/id',
                'https://u:p@example.com',
            ].map(externalBrowserUrl)
        ).toEqual(['https://example.com/path', null, null, null, null]);
    });
});

it('keeps Chromium identity without exposing Electron or the app in the browser user agent', () => {
    expect(browserUserAgent('Mozilla/5.0 ClowdyDev/1.0 Chrome/156 Electron/45 Safari/537', 'Clowdy Dev')).toBe(
        'Mozilla/5.0 Chrome/156 Safari/537'
    );
});

it('turns addresses and searches into valid web URLs and rejects malformed or credential-bearing URLs', () => {
    expect([
        browserAddress('localhost:3000/path'),
        browserAddress('192.168.1.10:8080'),
        browserAddress('devbox:3000'),
        browserAddress('example.com'),
        browserAddress('hello world'),
        browserAddress('http://'),
        browserAddress('https://user:secret@example.com'),
    ]).toEqual([
        'http://localhost:3000/path',
        'http://192.168.1.10:8080/',
        'http://devbox:3000/',
        'https://example.com/',
        'https://www.google.com/search?q=hello%20world',
        null,
        null,
    ]);
});

describe('a file of this computer in the address bar', () => {
    it('opens a typed file address or an absolute path, and turns a path into an address that keeps its name', () => {
        expect([
            browserAddress('file:///Users/dev/app/index.html'),
            browserAddress('  /Users/dev/my app/#1 ?.html '),
            browserAddress('C:\\Users\\dev\\page.html'),
            browserAddress('c:/Users/dev/page.html'),
        ]).toEqual([
            'file:///Users/dev/app/index.html',
            'file:///Users/dev/my%20app/%231%20%3F.html',
            'file:///C:/Users/dev/page.html',
            'file:///C:/Users/dev/page.html',
        ]);
    });

    it('refuses a file on another machine, which opening would reach out to', () => {
        expect([
            browserAddress('file://nas/share/page.html'),
            browserAddress('//nas/share/page.html'),
            browserAddress('\\\\nas\\share\\page.html'),
            fileUrl('relative/page.html'),
            localFileUrl('https://example.com/'),
        ]).toEqual([null, null, null, null, null]);
    });

    it('is not an address for the system browser, which would run what it finds', () => {
        expect(externalBrowserUrl('file:///Applications/Calculator.app')).toBeNull();
    });

    it('tells a web page, which the Files tab shows only as source, from the pictures and PDFs it previews', () => {
        expect(['a.html', 'b.HTM', 'c.xhtml', 'd.svg', 'e.pdf', 'f.png', 'g.md', 'html'].map(isWebPage)).toEqual([
            true,
            true,
            true,
            false,
            false,
            false,
            false,
            false,
        ]);
    });

    it('offers what the browser shows as it is, and not what it would save', () => {
        expect(
            ['a.html', 'b.HTM', 'c.svg', 'd.pdf', 'e.PNG', 'f.webp', 'g.ts', 'h.md', 'i.zip', 'html'].map(
                isBrowsableFile
            )
        ).toEqual([true, true, true, true, true, true, false, false, false, false]);
    });
});

describe('opening a tab outside the app', () => {
    const system = (real: string | null = resolve('page.html')): ExternalOpener & { calls: string[] } => {
        const calls: string[] = [];

        return {
            calls,
            openExternal: async url => void calls.push(`url ${url}`),
            openPath: async path => {
                calls.push(`path ${path}`);

                return '';
            },
            realFile: async () => real,
        };
    };

    it('gives a web page that is a file to the system, and no other file', () => {
        expect(
            [
                'file:///Users/dev/app/page.html',
                'file:///Users/dev/my%20app/Page.HTM#top',
                'file:///Applications/Calculator.app',
                'file:///Users/dev/app/script.sh',
                'file:///Users/dev/app/page.html/',
                'file://nas/share/page.html',
                'https://example.com/',
            ].map(canOpenExternally)
        ).toEqual([true, true, false, false, false, false, true]);
        expect(externalFileUrl('file:///Users/dev/my%20app/Page.HTM#top')).toBe(
            'file:///Users/dev/my%20app/Page.HTM#top'
        );
    });

    it('opens a web address in the browser of the system, and a page file by its real path', async () => {
        const web = system();

        await openTabExternally('https://example.com/a', web);
        expect(web.calls).toEqual(['url https://example.com/a']);

        const path = resolve('my app', 'page.html');
        const file = system(path);

        await openTabExternally(pathToFileURL(path).href, file);
        expect(file.calls).toEqual([`path ${path}`]);
    });

    it('refuses what is not a web page, a file that is gone, and a link that leads to something else', async () => {
        const refused = async (address: string, opener: ExternalOpener & { calls: string[] }) => {
            await expect(openTabExternally(address, opener)).rejects.toThrow();

            return opener.calls;
        };

        expect(await refused('file:///Applications/Calculator.app', system())).toEqual([]);
        expect(await refused(pathToFileURL(resolve('page.html')).href, system(null))).toEqual([]);
        // A page.html that is a link to a program: its real path is not a web page.
        expect(await refused(pathToFileURL(resolve('page.html')).href, system(resolve('tool.exe')))).toEqual([]);
        expect(await refused('javascript:alert(1)', system())).toEqual([]);
    });

    it('reports the failure the system gives', async () => {
        const failing = { ...system(), openPath: async () => 'No application knows how to open it' };

        await expect(openTabExternally(pathToFileURL(resolve('page.html')).href, failing)).rejects.toThrow(
            'No application knows how to open it'
        );
    });
});
