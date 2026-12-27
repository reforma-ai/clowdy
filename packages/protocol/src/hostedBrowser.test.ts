import { expect, test } from 'vitest';

import {
    hostedBrowserReplySchema,
    hostedBrowserRequestSchema,
    hostedBrowserTargetReplySchema,
    hostedBrowserTargetRequestSchema,
} from './hostedBrowser';

const sessionId = '11111111-1111-4111-8111-111111111111';
test('Auto viewport accepts bounded content size while legacy null stays unchanged', () => {
    const old = { action: 'viewport', sessionId, viewport: null };
    expect(hostedBrowserRequestSchema.parse(old)).toEqual(old);
    const fitted = { ...old, autoSize: { width: 320, height: 602 } };
    expect(hostedBrowserRequestSchema.parse(fitted)).toEqual(fitted);
});
test.each([
    { width: 199, height: 600 },
    { width: 3841, height: 600 },
    { width: 320.5, height: 600 },
])('Auto viewport rejects invalid dimensions %j', autoSize => {
    expect(
        hostedBrowserRequestSchema.safeParse({ action: 'viewport', sessionId, viewport: null, autoSize }).success
    ).toBe(false);
});
test('Auto dimensions cannot accompany explicit emulation', () => {
    expect(
        hostedBrowserRequestSchema.safeParse({
            action: 'viewport',
            sessionId,
            viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
            autoSize: { width: 320, height: 602 },
        }).success
    ).toBe(false);
});

test('keyboard advertisement requires an explicit positive marker and preserves legacy replies', () => {
    expect(hostedBrowserReplySchema.parse({})).toEqual({});
    expect(hostedBrowserReplySchema.parse({ keyboard: true, pointer: true })).toEqual({
        keyboard: true,
        pointer: true,
    });
    expect(hostedBrowserReplySchema.safeParse({ pointer: 'true' }).success).toBe(false);
    expect(hostedBrowserReplySchema.safeParse({ keyboard: 'true' }).success).toBe(false);
});

test('only an explicit four-input window enables pipelined streaming', () => {
    expect(hostedBrowserReplySchema.parse({})).toEqual({});
    expect(hostedBrowserReplySchema.parse({ inputWindow: 4 })).toEqual({ inputWindow: 4 });
    for (const inputWindow of [0, 1, 16, true])
        expect(hostedBrowserReplySchema.safeParse({ inputWindow }).success).toBe(false);
});

test('hosted target creation requires an explicit registered place selector', () => {
    const request = { action: 'open-manual', sessionId, url: 'https://example.test/', place: { folderId: 'folder' } };
    expect(hostedBrowserTargetRequestSchema.parse(request)).toEqual(request);
    expect(hostedBrowserTargetRequestSchema.safeParse({ ...request, place: undefined }).success).toBe(false);
    expect(hostedBrowserTargetRequestSchema.safeParse({ ...request, actor: { owner: true } }).success).toBe(false);
    expect(hostedBrowserRequestSchema.safeParse(request).success).toBe(false);
});
test('hosted target replies cannot conflate a selection acknowledgment with target metadata', () => {
    expect(hostedBrowserTargetReplySchema.safeParse({ generation: 'selection-1' }).success).toBe(true);
    expect(
        hostedBrowserTargetReplySchema.safeParse({
            generation: 'selection-1',
            target: { sessionId, tabId: 'tab', url: 'https://example.test/' },
        }).success
    ).toBe(false);
});
