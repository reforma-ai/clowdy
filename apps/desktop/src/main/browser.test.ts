import { describe, expect, it } from 'vitest';

import { browserAddress, externalBrowserUrl } from '../shared/browser';
import { browserUrl, browserUserAgent, parseBrowserCommand } from './browser';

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
