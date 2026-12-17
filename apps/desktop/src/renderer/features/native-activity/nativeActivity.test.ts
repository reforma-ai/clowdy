// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores/RootStore';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { watchNativeActivity } from './nativeActivity';

import type { NativeActivitySnapshot } from '../../../shared/nativeActivity';

describe('native activity publisher', () => {
    it('publishes exclusive placement changes and removes its listener on disposal', async () => {
        const updates: NativeActivitySnapshot[] = [];
        const stopOpen = vi.fn();
        const previous = window.desktop;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                nativeActivity: {
                    update: async (snapshot: NativeActivitySnapshot) => {
                        updates.push(snapshot);
                    },
                    onOpen: () => stopOpen,
                },
            },
        });
        const root = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
        notificationPreferences.setIndicator('header');
        const stop = watchNativeActivity(root);
        try {
            expect(updates.at(-1)?.enabled).toBe(false);
            notificationPreferences.setIndicator('menu-bar');
            await vi.waitFor(() => expect(updates.at(-1)?.enabled).toBe(true));
            notificationPreferences.setIndicator('hidden');
            await vi.waitFor(() => expect(updates.at(-1)?.enabled).toBe(false));
        } finally {
            stop();
            root.dispose();
            notificationPreferences.setIndicator('header');
            Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
        }
        expect(stopOpen).toHaveBeenCalledOnce();
    });

    it('routes native settings requests to notifications settings', () => {
        let openSettings: (() => void) | undefined;
        const previous = window.desktop;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'win32',
                nativeActivity: {
                    update: async () => {},
                    onOpen: () => () => {},
                    onOpenSettings: (listener: () => void) => {
                        openSettings = listener;
                        return () => {};
                    },
                },
            },
        });
        const root = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
        const spy = vi.spyOn(root.ui, 'openSettings');
        const stop = watchNativeActivity(root);
        try {
            openSettings?.();
            expect(spy).toHaveBeenCalledWith('notifications');
        } finally {
            stop();
            root.dispose();
            Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
        }
    });
});
