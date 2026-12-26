import { describe, expect, it } from 'vitest';

import { interactiveClientFrameSchema, interactiveError, isSlowRead } from './interactive';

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

describe('isSlowRead', () => {
    it.each([
        '/v1/projects/p/worktrees',
        '/v1/projects/p/worktree-removal-options',
        '/v1/projects/p/git',
        '/v1/projects/p/git/pull-request',
        '/v1/projects/p/git/pull-requests',
        '/v1/projects/p/git/github-access',
        '/v1/projects/p/chats/c/pull-requests',
        '/v1/github',
        '/v1/github/app',
        '/v1/gitlab',
        '/v1/git/github/account',
        '/v1/git/gitlab/account',
        '/v1/skills/briefback/update',
    ])('names %s', path => {
        expect(isSlowRead('GET', path)).toBe(true);
        expect(isSlowRead('POST', path)).toBe(false);
    });

    it.each([
        '/v1/servers',
        '/v1/skills',
        '/v1/skills/briefback',
        '/v1/agents',
        '/v1/agents/claude/models',
        '/v1/mcp',
        '/v1/projects/info',
        '/v1/projects/p/git/head',
        '/v1/projects/worktrees/files',
        '/v1/projects/p/snapshot',
    ])('leaves out %s', path => expect(isSlowRead('GET', path)).toBe(false));

    it('names a models read only when it starts the agent', () => {
        expect(isSlowRead('GET', '/v1/agents/claude/models', '?probe=1')).toBe(true);
        expect(isSlowRead('GET', '/v1/agents/claude/models', '?probe=0')).toBe(false);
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
