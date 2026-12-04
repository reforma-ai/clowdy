import { describe, expect, it } from 'vitest';

import { browserNavigationUrl } from './browserTool';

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
