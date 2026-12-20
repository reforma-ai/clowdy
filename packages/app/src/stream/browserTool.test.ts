import { describe, expect, it } from 'vitest';

import { browserNavigationUrl, browserPageTitle } from './browserTool';

import type { StreamItemBody } from '@clowdy/protocol';

type Tool = Extract<StreamItemBody, { kind: 'tool' }>;
const call = (url: string, name = 'mcp__playwright__browser_navigate'): Tool => ({
    kind: 'tool',
    toolCallId: 'call',
    name,
    state: 'done',
    input: { url },
});

describe('browser navigation events', () => {
    it('accepts an explicit web navigation', () => {
        expect(browserNavigationUrl(call('http://localhost:3000/page'))).toBe('http://localhost:3000/page');
    });
    it.each(['file:///tmp/private', 'javascript:alert(1)', 'https://user:secret@example.com/'])(
        'rejects unsafe addresses',
        url => {
            expect(browserNavigationUrl(call(url))).toBeUndefined();
        }
    );
    it('does not mistake a web fetch for an opened browser page', () => {
        expect(browserNavigationUrl(call('https://example.com/', 'web_fetch'))).toBeUndefined();
    });
});

describe("the daemon's own browser call", () => {
    const own = (fields: Partial<Tool> = {}): Tool => ({
        ...call('https://example.com/docs'),
        name: 'browser',
        input: { title: 'Open the docs', url: 'https://example.com/docs', pageTitle: ' Docs ' },
        ...fields,
    });

    it('is a site card when it opened a page, with the title of that page', () => {
        expect(browserNavigationUrl(own())).toBe('https://example.com/docs');
        expect(browserPageTitle(own())).toBe('Docs');
    });

    it('is no card when it did not open a page, failed or is still running', () => {
        expect(browserNavigationUrl(own({ input: { title: 'Click the menu' } }))).toBeUndefined();
        expect(browserNavigationUrl(own({ error: 'Timed out' }))).toBeUndefined();
        expect(browserNavigationUrl(own({ state: 'running' }))).toBeUndefined();
        expect(browserNavigationUrl(own({ input: { url: 'file:///tmp/private' } }))).toBeUndefined();
    });

    it('has a page title only when it is its own call', () => {
        expect(browserPageTitle(call('https://example.com/'))).toBeUndefined();
        expect(browserPageTitle(own({ input: { title: 'Click the menu' } }))).toBeUndefined();
    });
});
