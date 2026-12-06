import { reaction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';

import { BrowserSettingsStore } from './BrowserSettingsStore';

import type { BrowserSettings } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

const answer = (over: Partial<BrowserSettings> = {}): BrowserSettings => ({
    siteAccess: 'ask',
    enabled: true,
    revision: 'r1',
    ...over,
});

const memory = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        data,
    };
};

/** A daemon that holds the settings and rotates the revision on each read, as the real one does. */
function daemon(start: Partial<BrowserSettings> = {}) {
    let held = answer(start);
    let revision = 0;
    const fresh = () => `r${++revision}`;
    let current = '';
    const transport = {
        getBrowserSettings: vi.fn(async () => {
            current = fresh();
            return { ...held, revision: current };
        }),
        setBrowserEnabled: vi.fn(async (enabled: boolean, expected: string) => {
            if (expected !== current) throw new Error('Browser settings changed, reload and try again');
            held = { ...held, enabled };
            current = fresh();
            return { ...held, revision: current };
        }),
        setBrowserSiteAccess: vi.fn(async (siteAccess: BrowserSettings['siteAccess'], expected: string) => {
            if (expected !== current) throw new Error('Browser settings changed, reload and try again');
            held = { ...held, siteAccess };
            current = fresh();
            return { ...held, revision: current };
        }),
    };

    return { transport, store: new BrowserSettingsStore(transport as unknown as Transport) };
}

describe('the browser settings of the window', () => {
    it('behaves as before the switch existed until the daemon has answered', async () => {
        const { store } = daemon({ enabled: false });

        expect(store.enabled).toBe(true);
        expect(store.status).toBe('idle');
        expect(store.ready).toBe(false);
        await store.load();
        expect(store.enabled).toBe(false);
        expect(store.status).toBe('ready');
        expect(store.ready).toBe(true);
    });

    it('starts with the last answer it kept, so a browser that was turned off does not show for a moment', async () => {
        const storage = memory();
        const first = new BrowserSettingsStore(daemon({ enabled: false }).transport as unknown as Transport, storage);

        await first.load();
        expect(storage.data.get('clowdy:browser:enabled')).toBe('false');

        const next = new BrowserSettingsStore(daemon({ enabled: false }).transport as unknown as Transport, storage);

        expect(next.enabled).toBe(false);
        expect(next.ready).toBe(false);
        // Anything but a boolean is no answer at all.
        expect(
            new BrowserSettingsStore(
                daemon().transport as unknown as Transport,
                memory({ 'clowdy:browser:enabled': '"no"' })
            ).enabled
        ).toBe(true);
    });

    it('keeps the answer it had while a read fails, and says so', async () => {
        const { store, transport } = daemon({ enabled: false });

        await store.load();
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        await store.load();
        expect(store.status).toBe('failed');
        expect(store.error).toBe('load');
        expect(store.enabled).toBe(false);
        await store.load();
        expect(store.error).toBeUndefined();
    });

    it('shares a read that is under way and never rejects', async () => {
        const { store, transport } = daemon();

        await Promise.all([store.load(), store.load(), store.load()]);
        expect(transport.getBrowserSettings).toHaveBeenCalledOnce();
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        await expect(store.load()).resolves.toBeUndefined();
    });

    it('turns the browser off and on with the revision of the last read, and tells observers each time', async () => {
        const { store, transport } = daemon();
        const seen: boolean[] = [];

        await store.load();
        const stop = reaction(
            () => store.enabled,
            enabled => seen.push(enabled)
        );

        expect(await store.setEnabled(false)).toBe(true);
        expect(transport.setBrowserEnabled).toHaveBeenLastCalledWith(false, 'r1');
        expect(store.enabled).toBe(false);
        expect(await store.setEnabled(true)).toBe(true);
        expect(transport.setBrowserEnabled).toHaveBeenLastCalledWith(true, 'r2');
        expect(seen).toEqual([false, true]);
        stop();
    });

    it('writes the site access without touching the switch', async () => {
        const { store } = daemon({ enabled: false });

        await store.load();
        expect(await store.setSiteAccess('allow')).toBe(true);
        expect(store.settings).toMatchObject({ siteAccess: 'allow', enabled: false });
    });

    it('is saving, and not ready, while a change is on its way', async () => {
        const { store, transport } = daemon();
        const sent = Promise.withResolvers<BrowserSettings>();

        await store.load();
        transport.setBrowserEnabled.mockReturnValueOnce(sent.promise);
        const pending = store.setEnabled(false);

        expect(store.saving).toBe(true);
        expect(store.ready).toBe(false);
        sent.resolve(answer({ enabled: false, revision: 'r9' }));
        await pending;
        expect(store.saving).toBe(false);
        expect(store.ready).toBe(true);
    });

    it('does not let a read fence a change that is on its way: they run one after the other', async () => {
        const { store, transport } = daemon();

        await store.load();
        const change = store.setEnabled(false);
        const read = store.load();

        await Promise.all([change, read]);
        expect(await change).toBe(true);
        expect(store.settings).toMatchObject({ enabled: false });
        expect(transport.getBrowserSettings).toHaveBeenCalledTimes(2);
    });

    it('reads a change that could not be confirmed back, and shows what the daemon holds', async () => {
        const { store, transport } = daemon();

        await store.load();
        // The daemon committed it, and the answer was lost.
        transport.setBrowserEnabled.mockImplementationOnce(async () => {
            await transport.getBrowserSettings();
            throw new Error('response lost');
        });
        expect(await store.setEnabled(false)).toBe(false);
        expect(store.error).toBeUndefined();
        expect(store.settings?.revision).toBe('r3');
        expect(store.ready).toBe(true);
    });

    it('is unknown when a change cannot be confirmed and the read after it fails too', async () => {
        const { store, transport } = daemon();

        await store.load();
        transport.setBrowserEnabled.mockRejectedValueOnce(new Error('offline'));
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        expect(await store.setEnabled(false)).toBe(false);
        expect(store.error).toBe('unknown');
        expect(store.settings).toBeUndefined();
        expect(store.ready).toBe(false);
        await store.load();
        expect(store.error).toBeUndefined();
        expect(store.ready).toBe(true);
    });

    it('refuses a change before the daemon has been read, without sending it', async () => {
        const { store, transport } = daemon();

        // The refusal is followed by a read, so the window learns what the daemon holds.
        expect(await store.setEnabled(false)).toBe(false);
        expect(transport.setBrowserEnabled).not.toHaveBeenCalled();
        expect(store.settings).toBeDefined();
        expect(store.enabled).toBe(true);
    });
});
