import { createPrerelease } from '../../desktop/scripts/github';

export const mobileReleaseTags = { stable: 'mobile', nightly: 'mobile-nightly' } as const;
export const androidManifest = 'Clowdy-android.json';
export const nightlyTestFlightManifest = 'Clowdy-testflight.json';

export type MobileReleaseChannel = keyof typeof mobileReleaseTags;

export function releaseChannel(channel = 'stable'): MobileReleaseChannel {
    if (channel === 'stable' || channel === 'nightly') return channel;
    throw new Error(`Unknown mobile release channel: ${channel}`);
}

export function publishedBuildCode(manifest: string | undefined): number {
    if (manifest === undefined) return 0;
    const versionCode: unknown = JSON.parse(manifest)?.versionCode;
    if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode < 1) {
        throw new Error('Invalid published mobile build number');
    }
    return versionCode;
}

export function createMobilePrerelease(channel: MobileReleaseChannel, target: string): Promise<void> {
    const name = channel === 'nightly' ? 'Clowdy Nightly' : 'Clowdy';
    return createPrerelease({
        tag: mobileReleaseTags[channel],
        title: `${name} mobile builds`,
        notes: `Download the highest-version APK below to install ${name} for Android. The app checks this release for updates after installation. iPhone and iPad builds are available through TestFlight.`,
        target,
    });
}
