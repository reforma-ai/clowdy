import { describe, expect, it, vi } from 'vitest';

import { createMcpOAuthBroker } from './mcpOAuth';

describe('createMcpOAuthBroker', () => {
    it('listens on loopback /callback, ignores mismatched state, and returns code on matching state', async () => {
        const opened: string[] = [];
        const broker = createMcpOAuthBroker(async url => {
            opened.push(url);
        });

        try {
            const { sessionId, redirectUri } = await broker.begin();
            expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

            const completion = broker.complete({
                sessionId,
                authorizeUrl: 'https://auth.example.com/authorize?client_id=abc',
                state: 'expected-state',
            });

            await vi.waitFor(() => {
                expect(opened).toEqual(['https://auth.example.com/authorize?client_id=abc']);
            });

            // Mismatched state is rejected with 400 and does not resolve the flow.
            const bad = await fetch(`${redirectUri}?state=wrong&code=bad`);
            expect(bad.status).toBe(400);
            expect(await bad.text()).toContain('<h1 class="auth-heading">Sign-in could not be completed</h1>');

            // Matching state resolves with the authorization code and returns 200 HTML cleanly.
            const good = await fetch(`${redirectUri}?state=expected-state&code=good-code`);
            expect(good.status).toBe(200);
            expect(good.headers.get('cache-control')).toBe('no-store');
            expect(good.headers.get('referrer-policy')).toBe('no-referrer');
            const html = await good.text();
            expect(html).toContain('<h1 class="auth-heading">Authorization complete</h1>');
            expect(html).toContain('class="auth-presentation" aria-hidden="true"');
            expect(html).not.toContain('good-code');
            expect(await completion).toEqual({
                state: 'expected-state',
                code: 'good-code',
            });
        } finally {
            broker.dispose();
        }
    });

    it('rejects non-http(s) authorize URLs and supports cancellation', async () => {
        const broker = createMcpOAuthBroker(async () => undefined);
        try {
            const s1 = await broker.begin();
            await expect(
                broker.complete({
                    sessionId: s1.sessionId,
                    authorizeUrl: 'javascript:alert(1)',
                    state: 'st1',
                })
            ).rejects.toThrow('Invalid authorization URL');

            const s2 = await broker.begin();
            const pending = broker.complete({
                sessionId: s2.sessionId,
                authorizeUrl: 'https://auth.example.com/authorize',
                state: 'st2',
            });
            await expect(
                broker.complete({
                    sessionId: s2.sessionId,
                    authorizeUrl: 'https://auth.example.com/authorize',
                    state: 'st2-dup',
                })
            ).rejects.toThrow('already in progress');
            await broker.cancel(s2.sessionId);
            await expect(pending).rejects.toThrow('cancelled');
        } finally {
            broker.dispose();
        }
    });
});
