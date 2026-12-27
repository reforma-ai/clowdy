import { describe, expect, test } from 'vitest';

import { hostedBrowserRequestSchema } from './hostedBrowser';
import {
    decodeHostedBrowserStreamClientMessage,
    decodeHostedBrowserStreamFrame,
    encodeHostedBrowserStreamFrame,
    HOSTED_BROWSER_STREAM_MAX_DATA_BYTES,
} from './hostedBrowserStream';

const frame = {
    sequence: 1,
    revision: 0,
    format: 'jpeg' as const,
    data: new Uint8Array([255, 216, 255, 217]),
    url: 'http://fixture/',
    controls: { canGoBack: false, canGoForward: true, viewport: null },
    crop: { x: 0, y: 12, width: 800, height: 600 },
};
describe('hosted browser stream wire', () => {
    test('one packet correlates revision zero, sequence, geometry and image bytes', () => {
        const encoded = encodeHostedBrowserStreamFrame(frame);
        expect(Array.from(encoded.slice(0, 4))).toEqual([72, 66, 83, 1]);
        expect(decodeHostedBrowserStreamFrame(encoded)).toEqual(frame);
    });
    test('keeps a device-rendered PNG with the same frame', () => {
        const favicon =
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';
        const withIcon = { ...frame, favicon };
        expect(decodeHostedBrowserStreamFrame(encodeHostedBrowserStreamFrame(withIcon))).toEqual(withIcon);
    });
    test.each([
        'http://fixture/favicon.png',
        'data:image/svg+xml;base64,PHN2Zz4=',
        `data:image/png;base64,iVBORw0KGgo${'A'.repeat(8 * 1024)}`,
    ])('refuses an invalid favicon payload %#', favicon => {
        expect(() => encodeHostedBrowserStreamFrame({ ...frame, favicon })).toThrow(RangeError);
    });
    test('rejects a truncated packet and an unnegotiated version', () => {
        const encoded = encodeHostedBrowserStreamFrame(frame);
        expect(decodeHostedBrowserStreamFrame(encoded.slice(0, 8))).toBeNull();
        encoded[3] = 2;
        expect(decodeHostedBrowserStreamFrame(encoded)).toBeNull();
    });
    test('bounds encoded image bytes', () => {
        expect(() =>
            encodeHostedBrowserStreamFrame({ ...frame, data: new Uint8Array(HOSTED_BROWSER_STREAM_MAX_DATA_BYTES + 1) })
        ).toThrow(RangeError);
    });
    test.each(['close', 'frame'])('refuses HTTP-only %s actions in stream controls', action => {
        expect(
            decodeHostedBrowserStreamClientMessage(
                JSON.stringify({
                    type: 'control',
                    version: 1,
                    id: 1,
                    inputEpoch: 0,
                    revision: 0,
                    action: { action, sessionId: '11111111-1111-4111-8111-111111111111' },
                })
            )
        ).toBeNull();
    });
    test('validates the original control fields and rejects binary control input', () => {
        expect(decodeHostedBrowserStreamClientMessage(new Uint8Array([1]))).toBeNull();
        expect(
            decodeHostedBrowserStreamClientMessage(
                JSON.stringify({
                    type: 'control',
                    version: 1,
                    id: 1,
                    inputEpoch: 0,
                    revision: 0,
                    action: { action: 'click', sessionId: '11111111-1111-4111-8111-111111111111', x: 2, y: 0 },
                })
            )
        ).toBeNull();
    });
});

test.each([
    { action: 'type', text: 'Привет 🦊' },
    { action: 'type', text: 'a'.repeat(1024) },
    { action: 'key', key: 'Control+Backspace' },
    { action: 'key', key: 'ArrowLeft' },
])('accepts bounded focused stream input $action', action => {
    expect(
        decodeHostedBrowserStreamClientMessage(
            JSON.stringify({
                type: 'control',
                version: 1,
                id: 1,
                inputEpoch: 0,
                revision: 0,
                action: { ...action, sessionId: '11111111-1111-4111-8111-111111111111' },
            })
        )?.type
    ).toBe('control');
});

test.each([
    { action: 'type', text: 'a'.repeat(1025) },
    { action: 'key', key: 'F13' },
    { action: 'key', key: 'a' },
    { action: 'key', key: 'super+Enter' },
    { action: 'type', text: 'allowed', ref: 1 },
])('rejects invalid or unresolved focused input $action', action => {
    expect(
        decodeHostedBrowserStreamClientMessage(
            JSON.stringify({
                type: 'control',
                version: 1,
                id: 1,
                inputEpoch: 0,
                revision: 0,
                action: { ...action, sessionId: '11111111-1111-4111-8111-111111111111' },
            })
        )
    ).toBeNull();
});

test.each([
    { action: 'type', text: 'Hello' },
    { action: 'key', key: 'Enter' },
])('keeps keyboard controls outside legacy HTTP', action => {
    expect(
        hostedBrowserRequestSchema.safeParse({ ...action, sessionId: '11111111-1111-4111-8111-111111111111' }).success
    ).toBe(false);
});

test.each([
    { action: 'pointer', phase: 'down', x: 0.2, y: 0.3, button: 'left' },
    { action: 'pointer', phase: 'move', x: 1, y: 0, modifiers: 15 },
    { action: 'pointer', phase: 'up', x: 0.5, y: 0.5, button: 'right', clickCount: 2 },
    { action: 'pointer', phase: 'cancel' },
    { action: 'wheel', x: 0.5, y: 0.5, deltaX: -1000, deltaY: 1000 },
])('validates bounded rich mouse controls $action $phase', action => {
    const message = {
        type: 'control',
        version: 1,
        id: 1,
        inputEpoch: 0,
        revision: 0,
        action: { ...action, sessionId: '11111111-1111-4111-8111-111111111111' },
    };
    expect(decodeHostedBrowserStreamClientMessage(JSON.stringify(message))).toEqual(message);
    expect(hostedBrowserRequestSchema.safeParse(message.action).success).toBe(false);
});
test.each([
    { action: 'pointer', phase: 'cancel', x: 0.5, y: 0.5 },
    { action: 'pointer', phase: 'down', x: -1, y: 0, button: 'left' },
    { action: 'pointer', phase: 'move', x: 0, y: 0, buttons: 1 },
    { action: 'wheel', x: 0, y: 0, deltaX: 1001, deltaY: 0 },
])('rejects arbitrary mouse fields and excessive bounds $phase', action => {
    expect(
        decodeHostedBrowserStreamClientMessage(
            JSON.stringify({
                type: 'control',
                version: 1,
                id: 1,
                inputEpoch: 0,
                revision: 0,
                action: { ...action, sessionId: '11111111-1111-4111-8111-111111111111' },
            })
        )
    ).toBeNull();
});

test('every input names a bounded epoch', () => {
    const message = {
        type: 'control',
        version: 1,
        id: 1,
        revision: 0,
        action: { action: 'click', sessionId: '11111111-1111-4111-8111-111111111111', x: 0.5, y: 0.5 },
    };
    const decode = (inputEpoch?: number) =>
        decodeHostedBrowserStreamClientMessage(JSON.stringify({ ...message, inputEpoch }));
    expect(decode(3)).toEqual({ ...message, inputEpoch: 3 });
    for (const inputEpoch of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) expect(decode(inputEpoch)).toBeNull();
});
