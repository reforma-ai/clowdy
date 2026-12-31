import { registerPlugin } from '@capacitor/core';
import { GITHUB_URL } from '@clowdy/constants';
import { observable, runInAction } from 'mobx';

import { nativeFetch } from './nativeFetch';

import type { MobileAppUpdate, MobileAppUpdates } from '@clowdy/app/platform/mobileHooks';

interface AndroidRelease {
    version: string;
    versionCode: number;
    sha256: string;
    size: number;
}

type AndroidReleaseChannel = 'stable' | 'nightly';

interface AndroidUpdatesPlugin {
    getInfo(): Promise<{ enabled: boolean; version: string; versionCode: number; channel: AndroidReleaseChannel }>;
    install(release: AndroidRelease): Promise<{ status: 'installer' | 'permission' }>;
}

const releaseOrigins = new Set([
    'https://github.com',
    'https://release-assets.githubusercontent.com',
    'https://objects.githubusercontent.com',
]);

async function readRelease(fetchRelease: typeof nativeFetch, channel: AndroidReleaseChannel): Promise<Response> {
    const releaseTag = channel === 'nightly' ? 'mobile-nightly' : 'mobile';
    let url = new URL(`${GITHUB_URL}/releases/download/${releaseTag}/Clowdy-android.json`);
    const signal = AbortSignal.timeout(20_000);
    // The Android HTTP bridge exposes redirects so authenticated backend calls can refuse them.
    for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await fetchRelease(url, {
            redirect: 'follow',
            headers: { 'cache-control': 'no-cache' },
            signal,
        });
        if (response.status < 300 || response.status >= 400) return response;
        const location = response.headers.get('location');
        if (!location) throw new Error('Missing Android release redirect location');
        url = new URL(location, url);
        if (!releaseOrigins.has(url.origin)) throw new Error('Unexpected Android release host');
    }

    throw new Error('Too many Android release redirects');
}

function parseRelease(value: unknown): AndroidRelease {
    const release = value as Partial<AndroidRelease> | null;
    if (
        typeof release?.version !== 'string' ||
        !/^\d+\.\d+\.\d+$/.test(release.version) ||
        typeof release.versionCode !== 'number' ||
        !Number.isInteger(release.versionCode) ||
        release.versionCode < 1 ||
        release.versionCode > 2_147_483_647 ||
        typeof release.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(release.sha256) ||
        typeof release.size !== 'number' ||
        !Number.isInteger(release.size) ||
        release.size < 1 ||
        release.size > 512 * 1024 * 1024
    ) {
        throw new Error('Invalid Android release metadata');
    }

    const { version, versionCode, size, sha256 } = release;
    return { version, versionCode, size, sha256 };
}

export function createAndroidUpdates(plugin: AndroidUpdatesPlugin, fetchRelease = nativeFetch): MobileAppUpdates {
    const availableVersion = observable.box<string | undefined>(undefined);
    let pending: Promise<MobileAppUpdate | null> | undefined;
    let installation: { versionCode: number; result: Promise<'installer' | 'permission'> } | undefined;

    async function checkRelease(): Promise<MobileAppUpdate | null> {
        const info = await plugin.getInfo();
        if (!info.enabled) return null;

        const response = await readRelease(fetchRelease, info.channel);
        // There is no metadata until the first Android release publishes.
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Couldn't check for an Android update (${response.status})`);

        const release = parseRelease(await response.json());
        if (release.versionCode <= info.versionCode) return null;

        return {
            version: release.version,
            async install() {
                if (installation?.versionCode === release.versionCode) return installation.result;
                if (installation) throw new Error('Another Android update is downloading');
                const result = plugin
                    .install(release)
                    .then(({ status }) => status)
                    .finally(() => {
                        installation = undefined;
                    });
                installation = { versionCode: release.versionCode, result };
                return result;
            },
        };
    }

    return {
        get availableVersion() {
            return availableVersion.get();
        },
        async getVersion() {
            const info = await plugin.getInfo();
            return info.enabled ? info.version : null;
        },
        check() {
            return (pending ??= checkRelease()
                .then(update => {
                    runInAction(() => availableVersion.set(update?.version));
                    return update;
                })
                .finally(() => {
                    pending = undefined;
                }));
        },
    };
}

export const androidUpdates = createAndroidUpdates(registerPlugin<AndroidUpdatesPlugin>('ClowdyUpdates'));
