import { createPrerelease } from '../../desktop/scripts/github';

export const mobileReleaseTags = { stable: 'mobile', nightly: 'mobile-nightly' } as const;
export const androidManifest = 'Clowdy-android.json';
export const testFlightManifest = 'Clowdy-testflight.json';

export type MobileReleaseChannel = keyof typeof mobileReleaseTags;

export function releaseChannel(channel = 'stable'): MobileReleaseChannel {
    if (channel === 'stable' || channel === 'nightly') return channel;
    throw new Error(`Unknown mobile release channel: ${channel}`);
}

export function publishedMobileBuild(manifest: string | undefined): { versionCode: number; revision?: string } {
    if (manifest === undefined) return { versionCode: 0 };
    const metadata = JSON.parse(manifest) as { versionCode?: unknown; revision?: unknown } | null;
    const versionCode = metadata?.versionCode;
    if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode < 1) {
        throw new Error('Invalid published mobile build number');
    }
    const revision = metadata?.revision;
    return {
        versionCode,
        revision: typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision) ? revision : undefined,
    };
}

export function publishedBuildCode(manifest: string | undefined): number {
    return publishedMobileBuild(manifest).versionCode;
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
