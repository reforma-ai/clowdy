import { describe, expect, it } from 'vitest';

import {
    BROWSER_ACTION_TYPES,
    BROWSER_CONTRACT_VERSION,
    BROWSER_ERROR,
    BROWSER_LEASE_STATES,
    browserActionSchema,
    browserContextSchema,
    browserDesktopMessageSchema,
    browserRequestSchema,
    browserResultSchema,
    safeBrowserError,
} from './browser';

const valid = {
    open: { type: 'open', url: 'https://example.test/' },
    navigate: { type: 'navigate', history: 'back' },
    observe: { type: 'observe', mode: 'interactive', full: true },
    find: { type: 'find', role: 'button', name: 'Save', max: 5 },
    click: { type: 'click', target: { ref: 12 }, count: 2, button: 'right', modifiers: ['shift'] },
    hover: { type: 'hover', target: { x: 10, y: 20.5 } },
    drag: { type: 'drag', from: { ref: 3 }, to: { x: 400, y: 20 }, steps: 12 },
    type: { type: 'type', ref: null, text: 'hello' },
    key: { type: 'key', ref: 4, key: 'Control+a' },
    setValue: { type: 'setValue', ref: 7, value: '42' },
    select: { type: 'select', ref: 8, option: 'Second' },
    scroll: { type: 'scroll', target: { ref: 9 }, direction: 'down', pages: 0.5 },
    screenshot: { type: 'screenshot', clip: { x: 0, y: 0, width: 100, height: 50 }, fullPage: false },
    logs: { type: 'logs', levels: ['error', 'network'], limit: 20 },
    dialog: { type: 'dialog', action: 'accept', text: 'yes' },
    viewport: { type: 'viewport', width: 393, height: 852, mobile: true, deviceScaleFactor: 3 },
    handoff: { type: 'handoff', reason: 'authentication', message: 'Sign in, then say done' },
} as const;

const png = { mimeType: 'image/png', data: 'AAAA' };
const token = '123e4567-e89b-42d3-a456-426614174000';

describe('document context', () => {
    it('carries separate site, selected local-file and opaque document identities', () => {
        const context = {
            generation: token,
            top: { kind: 'local-file', generation: token },
            complete: false,
            frames: [
                { kind: 'site', origin: 'https://example.test', generation: token },
                { kind: 'opaque', generation: token },
            ],
        };
        expect(browserContextSchema.parse(context)).toEqual(context);
    });
    it.each([
        { kind: 'site', origin: 'https://example.test/path', generation: token },
        { kind: 'site', origin: 'file://', generation: token },
        { kind: 'site', origin: 'https://user:pass@example.test', generation: token },
        { kind: 'local-file', generation: token, path: '/private' },
        { kind: 'opaque', generation: '' },
        { kind: 'local-file', generation: '/Users/me/private.html' },
    ])('rejects a document identity that leaks or misrepresents its origin', top => {
        expect(browserContextSchema.safeParse({ generation: token, top, frames: [], complete: false }).success).toBe(
            false
        );
    });
});

describe('browser actions', () => {
    it('lists the supported actions in order', () => {
        expect(BROWSER_ACTION_TYPES).toEqual([
            'open',
            'context',
            'navigate',
            'observe',
            'find',
            'click',
            'hover',
            'drag',
            'type',
            'paste',
            'markTab',
            'key',
            'setValue',
            'selectText',
            'select',
            'scroll',
            'screenshot',
            'viewport',
            'logs',
            'dialog',
            'handoff',
        ]);
    });

    it.each(Object.entries(valid))('accept the %s action with its documented parameters', (_name, action) => {
        expect(browserActionSchema.safeParse(action).success).toBe(true);
    });

    it.each([
        ['a size', { type: 'viewport', width: 200, height: 3840 }],
        ['a reset', { type: 'viewport', reset: true }],
        ['a read of the size now', { type: 'viewport' }],
    ])('accepts a viewport that is %s', (_name, action) => {
        expect(browserActionSchema.safeParse(action).success).toBe(true);
    });

    it.each([
        ['both an address and a history step', { type: 'navigate', url: 'https://example.test/', history: 'back' }],
        ['neither an address nor a history step', { type: 'navigate' }],
        ['a target of a ref and a point at once', { type: 'click', target: { ref: 1, x: 2, y: 3 } }],
        ['a ref that is not a line number', { type: 'setValue', ref: 0, value: '' }],
        ['text over the limit', { type: 'type', ref: null, text: 'x'.repeat(16_001) }],
        ['a key with characters outside the list', { type: 'key', ref: null, key: 'a;rm -rf' }],
        ['a field the action does not have', { type: 'scroll', target: { x: 1, y: 1 }, direction: 'up', speed: 2 }],
        ['an action that does not exist', { type: 'eval', code: '1' }],
        ['a viewport with a width and no height', { type: 'viewport', width: 400 }],
        ['a viewport that is a reset and a size', { type: 'viewport', reset: true, width: 400, height: 400 }],
        ['a viewport with a ratio and no size', { type: 'viewport', deviceScaleFactor: 2 }],
        ['a viewport smaller than the least', { type: 'viewport', width: 199, height: 400 }],
        ['a viewport larger than the most', { type: 'viewport', width: 400, height: 3841 }],
        ['a viewport of a fraction of a pixel', { type: 'viewport', width: 400.5, height: 400 }],
        ['a viewport with a ratio out of range', { type: 'viewport', width: 400, height: 400, deviceScaleFactor: 5 }],
        ['a viewport whose mobile is not a flag', { type: 'viewport', width: 400, height: 400, mobile: 'yes' }],
        ['a reset that is false', { type: 'viewport', reset: false }],
    ])('refuse %s', (_name, action) => {
        expect(browserActionSchema.safeParse(action).success).toBe(false);
    });
});

const request = {
    type: 'action',
    actionId: 'a',
    leaseId: 'l',
    runId: 'r',
    chatId: 'c',
    spaceId: 'p',
    action: valid.open,
};
const result = {
    url: 'https://example.test/',
    title: 'Example',
    generation: 3,
    uiImage: { mimeType: 'image/jpeg', data: 'AAAA' },
    userActiveMs: 250,
    notices: ['A popup was denied'],
};

describe('browser requests and results', () => {
    it('accept a request that names the lease, the run, the chat and one action', () => {
        expect(browserRequestSchema.safeParse(request).success).toBe(true);
    });

    it('accepts and trims a call title', () => {
        expect(browserRequestSchema.parse({ ...request, callTitle: '  Review page  ' })).toMatchObject({
            callTitle: 'Review page',
        });
    });

    it('accepts a title-clear message without an action or page content', () => {
        expect(browserRequestSchema.parse({ type: 'activity', leaseId: 'l' })).toEqual({
            type: 'activity',
            leaseId: 'l',
        });
        expect(
            browserRequestSchema.safeParse({ type: 'activity', leaseId: 'l', url: 'https://example.test/private' })
                .success
        ).toBe(false);
    });

    it('accept a result with the page, its generation and a capture for the chat apart from the model', () => {
        expect(browserResultSchema.safeParse(result).success).toBe(true);
    });

    it.each([
        ['a request without the run', browserRequestSchema, { ...request, runId: undefined }],
        ['a blank call title', browserRequestSchema, { ...request, callTitle: '  ' }],
        ['a call title over the limit', browserRequestSchema, { ...request, callTitle: 'a'.repeat(121) }],
        ['a result without the generation', browserResultSchema, { ...result, generation: undefined }],
        [
            'a capture over the size limit',
            browserResultSchema,
            { ...result, image: { ...png, data: 'x'.repeat(4 * 1024 * 1024 + 1) } },
        ],
        [
            'a capture that is neither PNG nor JPEG',
            browserResultSchema,
            { ...result, image: { ...png, mimeType: 'image/gif' } },
        ],
    ])('refuse %s', (_name, schema, value) => {
        expect(schema.safeParse(value).success).toBe(false);
    });
});

describe('the desktop messages', () => {
    it('open with a hello that may list actions this contract does not know', () => {
        const hello = { type: 'hello', version: BROWSER_CONTRACT_VERSION + 1, actions: ['open', 'teleport'] };
        expect(browserDesktopMessageSchema.safeParse(hello)).toEqual({ success: true, data: hello });
    });

    it('read a hello that a newer desktop gave a field this contract does not have', () => {
        const hello = { type: 'hello', version: BROWSER_CONTRACT_VERSION + 1, actions: ['open'], build: '9' };
        expect(browserDesktopMessageSchema.safeParse(hello)).toEqual({
            success: true,
            data: { type: 'hello', version: BROWSER_CONTRACT_VERSION + 1, actions: ['open'] },
        });
    });

    it('answer an action with an error of at most 2048 characters', () => {
        const answer = { type: 'result', leaseId: 'l', actionId: 'a', error: 'x'.repeat(2048) };
        expect(browserDesktopMessageSchema.safeParse(answer).success).toBe(true);
    });

    it.each([
        ['an error over 2048 characters', { type: 'result', leaseId: 'l', actionId: 'a', error: 'x'.repeat(2049) }],
        ['the takeover the old contract had', { type: 'takeover', leaseId: 'l' }],
    ])('refuse %s', (_name, message) => {
        expect(browserDesktopMessageSchema.safeParse(message).success).toBe(false);
    });
});

describe('the contract', () => {
    it('has the four lease states', () => {
        expect(BROWSER_LEASE_STATES).toEqual(['active', 'paused', 'handed_off', 'ended']);
    });

    it('says what a model reads, one sentence each', () => {
        expect([
            BROWSER_ERROR.staleRef(12),
            BROWSER_ERROR.missingRef(12),
            BROWSER_ERROR.coveredRef(12, '31 button "Cookie banner"'),
            BROWSER_ERROR.offscreenRef(12),
            BROWSER_ERROR.disabledRef(12),
            BROWSER_ERROR.hiddenRef(12),
            BROWSER_ERROR.tabHidden,
            BROWSER_ERROR.paused,
            BROWSER_ERROR.userIntervened,
            BROWSER_ERROR.revoked,
            BROWSER_ERROR.otherChat,
            BROWSER_ERROR.debuggerUnavailable,
            BROWSER_ERROR.updateRequired,
        ]).toEqual([
            'Ref 12 is stale: the page changed. Read the page again.',
            'Ref 12 does not exist. Read the page again.',
            'Ref 12 is covered by 31 button "Cookie banner". Close or scroll it away first.',
            'Ref 12 is outside the visible area and could not be scrolled into view.',
            'Ref 12 is disabled.',
            'Ref 12 is not visible.',
            'The browser tab is not visible. Ask the user to bring it back.',
            'The user paused the browser. Ask in chat before continuing.',
            'The user interacted with this tab. Read the current page before continuing.',
            'Browser control was revoked',
            'This browser tab belongs to another chat',
            'Browser debugger is unavailable',
            'Update Clowdy to use the browser',
        ]);
    });

    it('passes through fixed contract errors and masks unknown desktop strings', () => {
        expect(safeBrowserError(BROWSER_ERROR.otherChat)).toBe(BROWSER_ERROR.otherChat);
        expect(safeBrowserError(BROWSER_ERROR.debuggerUnavailable)).toBe(BROWSER_ERROR.debuggerUnavailable);
        expect(safeBrowserError(BROWSER_ERROR.localAttachmentRequired)).toBe(BROWSER_ERROR.localAttachmentRequired);
        expect(safeBrowserError(BROWSER_ERROR.optionUnavailable)).toBe(BROWSER_ERROR.optionUnavailable);
        expect(safeBrowserError(BROWSER_ERROR.dialogOpen)).toBe(BROWSER_ERROR.dialogOpen);
        expect(safeBrowserError(BROWSER_ERROR.staleRef(7), { type: 'click', target: { ref: 7 } })).toBe(
            BROWSER_ERROR.staleRef(7)
        );
        expect(safeBrowserError(BROWSER_ERROR.staleRef(7), { type: 'click', target: { ref: 8 } })).toBe(
            'Browser action failed'
        );
        expect(safeBrowserError('https://private.example/secret')).toBe('Browser action failed');
    });
});
