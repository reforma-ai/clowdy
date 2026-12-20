// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GitAvatarsStore } from './gitAvatars';

describe('GitAvatarsStore', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('re-renders observer components when an avatar finishes loading, fetches noreply@clowdy.app, and handles errors', async () => {
        let now = 1000;
        const created: string[] = [];
        const revoked: string[] = [];
        vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
            const url = `blob:avatar-${created.length + 1}`;
            created.push(url);
            return url;
        });
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {
            revoked.push(url);
        });

        let calls = 0;
        const getGitAvatar = vi.fn(async (email: string) => {
            calls++;
            if (email === 'dana@example.com') return new Blob(['png'], { type: 'image/png' });
            if (email === 'noreply@clowdy.app') return new Blob(['clowdy'], { type: 'image/png' });
            if (email === 'flaky@example.com' && calls === 3) throw new Error('network');
            if (email === 'flaky@example.com') return new Blob(['png2'], { type: 'image/png' });
            return undefined;
        });

        const store = new GitAvatarsStore({ getGitAvatar }, () => now);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);

        const Probe = observer(({ email }: { email: string }) => {
            const src = store.src(email);
            return src ? <img src={src} alt={email} /> : <span>fallback</span>;
        });

        try {
            await act(async () => {
                root.render(<Probe email="dana@example.com" />);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();
            });
            await vi.waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:avatar-1'));
            expect(getGitAvatar).toHaveBeenCalledTimes(1);

            // Resolves noreply@clowdy.app through the daemon like any other author email.
            await store.load('noreply@clowdy.app');
            expect(store.src('noreply@clowdy.app')).toBe('blob:avatar-2');
            expect(getGitAvatar).toHaveBeenCalledTimes(2);

            // Failed requests are throttled briefly until TTL elapses, then recover.
            await store.load('flaky@example.com');
            expect(store.src('flaky@example.com')).toBeUndefined();
            await store.load('flaky@example.com');
            expect(calls).toBe(3);
            now += 31_000;
            await store.load('flaky@example.com');
            expect(store.src('flaky@example.com')).toBe('blob:avatar-3');

            // 404 misses stay cached for 15m.
            await store.load('missing@example.com');
            await store.load('missing@example.com');
            expect(getGitAvatar).toHaveBeenCalledTimes(5);

            store.dispose();
            expect(revoked).toEqual(['blob:avatar-1', 'blob:avatar-2', 'blob:avatar-3']);
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });
});
