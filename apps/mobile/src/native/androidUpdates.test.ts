import { describe, expect, it, vi } from 'vitest';

import { createAndroidUpdates } from './androidUpdates';

const apk = {
    version: '0.1.18',
    versionCode: 101,
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    size: 3,
};

function sideloaded(response: () => Response, versionCode = 100, channel: 'stable' | 'nightly' = 'stable') {
    const install = vi.fn<Parameters<typeof createAndroidUpdates>[0]['install']>(async () => ({ status: 'installer' }));
    const fetchRelease = vi.fn<NonNullable<Parameters<typeof createAndroidUpdates>[1]>>(async () => response());
    const updates = createAndroidUpdates(
        { getInfo: async () => ({ enabled: true, version: '0.1.17', versionCode, channel }), install },
        fetchRelease
    );
    return { updates, fetchRelease, install };
}

describe('Android update discovery', () => {
    it('hands the newer release metadata to the installer after an explicit action', async () => {
        const { updates, install, fetchRelease } = sideloaded(() => Response.json(apk));
        const update = await updates.check();
        const status = await update?.install();
        expect({
            version: update?.version,
            status,
            url: String(fetchRelease.mock.lastCall?.[0]),
            input: install.mock.lastCall?.[0],
        }).toEqual({
            version: '0.1.18',
            status: 'installer',
            url: 'https://github.com/reforma-ai/clowdy/releases/download/mobile/Clowdy-android.json',
            input: apk,
        });
    });

    it('reads Nightly metadata from the Nightly release', async () => {
        const { updates, fetchRelease } = sideloaded(() => Response.json(apk), 100, 'nightly');
        expect((await updates.check())?.version).toBe(apk.version);
        expect(String(fetchRelease.mock.lastCall?.[0])).toBe(
            'https://github.com/reforma-ai/clowdy/releases/download/mobile-nightly/Clowdy-android.json'
        );
    });

    it('follows the release redirect exposed by the Android HTTP bridge', async () => {
        const { updates, fetchRelease } = sideloaded(() => Response.json(apk));
        fetchRelease.mockResolvedValueOnce(
            Response.redirect('https://release-assets.githubusercontent.com/metadata', 302)
        );
        const update = await updates.check();
        expect({ version: update?.version, url: String(fetchRelease.mock.lastCall?.[0]) }).toEqual({
            version: '0.1.18',
            url: 'https://release-assets.githubusercontent.com/metadata',
        });
    });

    it('refuses a release redirect outside the GitHub download hosts', async () => {
        const { updates } = sideloaded(() => Response.redirect('https://example.com/metadata', 302));
        await expect(updates.check()).rejects.toThrow('Unexpected Android release host');
    });

    it('ignores an already installed build based on the Android version code', async () => {
        const { updates } = sideloaded(() => Response.json(apk), 101);
        await expect(updates.check()).resolves.toBeNull();
    });

    it('keeps a known update through a failed check and clears it when no newer release is found', async () => {
        const { updates, fetchRelease } = sideloaded(() => Response.json(apk));
        await updates.check();
        expect(updates.availableVersion).toBe('0.1.18');

        fetchRelease.mockRejectedValueOnce(new Error('Offline'));
        await expect(updates.check()).rejects.toThrow('Offline');
        expect(updates.availableVersion).toBe('0.1.18');

        fetchRelease.mockResolvedValueOnce(Response.json({ ...apk, version: '0.1.17', versionCode: 100 }));
        await updates.check();
        expect(updates.availableVersion).toBeUndefined();
    });

    it('treats a release without an APK as having no update', async () => {
        const { updates } = sideloaded(() => new Response(null, { status: 404 }));
        await expect(updates.check()).resolves.toBeNull();
    });

    it('reports an invalid checksum instead of offering the APK', async () => {
        const { updates } = sideloaded(() => Response.json({ ...apk, sha256: 'invalid' }));
        await expect(updates.check()).rejects.toThrow('Invalid Android release metadata');
    });

    it('does not check GitHub for a build without sideload updates', async () => {
        const fetchRelease = vi.fn();
        const updates = createAndroidUpdates(
            {
                getInfo: async () => ({ enabled: false, version: '1.0', versionCode: 1, channel: 'stable' }),
                install: vi.fn(),
            },
            fetchRelease
        );
        expect({
            version: await updates.getVersion(),
            update: await updates.check(),
            requests: fetchRelease.mock.calls,
        }).toEqual({
            version: null,
            update: null,
            requests: [],
        });
    });
});
