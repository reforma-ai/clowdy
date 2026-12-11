import { describe, expect, it } from 'vitest';

import { interactiveClientFrameSchema, interactiveError } from './interactive';

const request = { v: 1, type: 'request', id: 'r1', lane: 'interactive', method: 'GET', path: '/v1/snapshot' };

describe('interactiveClientFrameSchema', () => {
    it('accepts a request, a cancel, a subscription and its end', () => {
        const frames = [
            { ...request, body: { a: 1 }, timeoutMs: 5000 },
            { ...request, method: 'PATCH', body: { title: 'Changed' } },
            { v: 1, type: 'cancel', id: 'r1' },
            { v: 1, type: 'subscribe', id: 's1', cursor: 0, projectId: 'prj_1' },
            { v: 1, type: 'unsubscribe', id: 's1' },
        ];
        expect(frames.map(frame => interactiveClientFrameSchema.safeParse(frame).success)).toEqual([
            true,
            true,
            true,
            true,
            true,
        ]);
    });

    it.each([
        ['another version', { ...request, v: 2 }],
        ['a path outside the contract', { ...request, path: 'http://evil.example/v1/snapshot' }],
        ['an unknown lane', { ...request, lane: 'urgent' }],
        ['an unknown method', { ...request, method: 'TRACE' }],
        ['an id with spaces', { ...request, id: 'a b' }],
        ['an id over 64 characters', { ...request, id: 'x'.repeat(65) }],
        ['a time limit over the maximum', { ...request, timeoutMs: 300_001 }],
        ['a header the client tries to set', { ...request, headers: { authorization: 'Bearer x' } }],
        ['a negative cursor', { v: 1, type: 'subscribe', id: 's', cursor: -1 }],
    ])('refuses %s', (_name, frame) => {
        expect(interactiveClientFrameSchema.safeParse(frame).success).toBe(false);
    });
});

describe('interactiveError', () => {
    it('carries the outcome and leaves out what it was not given', () => {
        expect(interactiveError('overloaded', 'Full', 'not_started')).toEqual({
            v: 1,
            type: 'error',
            code: 'overloaded',
            message: 'Full',
            outcome: 'not_started',
        });
    });
});
