import { describe, expect, it } from 'vitest';

import {
    browserAddress,
    externalBrowserUrl,
    fileUrl,
    isBrowsableFile,
    isWebPage,
    localFileUrl,
} from '../shared/browser';
import { browserUrl, browserUserAgent, browserUserUrl, parseBrowserCommand } from './browser';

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

    it('refuses unrecognized commands', () => {
        expect(() => parseBrowserCommand({ type: 'execute', script: 'alert(1)' }, 1000, 800)).toThrow();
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
