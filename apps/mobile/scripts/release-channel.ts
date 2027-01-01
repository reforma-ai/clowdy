import { createPrerelease } from '../../desktop/scripts/github';

export const mobileReleaseTag = 'mobile';
/** Compatibility for callers migrated in the CI stage. Both names refer to the same shell. */
export const mobileReleaseTags = { stable: mobileReleaseTag, nightly: mobileReleaseTag } as const;
export const mobileOtaTags = { stable: 'mobile-ota', dev: 'mobile-ota-dev' } as const;
export const androidManifest = 'Clowdy-android.json';
export const testFlightManifest = 'Clowdy-testflight.json';

export type MobileReleaseChannel = keyof typeof mobileReleaseTags;

export function releaseChannel(channel = 'stable'): MobileReleaseChannel {
    if (channel === 'stable' || channel === 'nightly') return 'stable';
    throw new Error(`Unknown mobile release channel: ${channel}`);
}

export function publishedMobileBuild(manifest: string | undefined): {
    versionCode: number;
    revision?: string;
    version?: string;
} {
    if (manifest === undefined) return { versionCode: 0 };
    const metadata = JSON.parse(manifest) as {
        versionCode?: unknown;
        revision?: unknown;
        version?: unknown;
        shellVersion?: unknown;
    } | null;
    const versionCode = metadata?.versionCode;
    if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode < 1) {
        throw new Error('Invalid published mobile build number');
    }
    const revision = metadata?.revision;
    const version = [metadata?.shellVersion, metadata?.version].find(
        value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)
    );
    return {
        versionCode,
        version: typeof version === 'string' ? version : undefined,
        revision: typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision) ? revision : undefined,
    };
}

export function publishedBuildCode(manifest: string | undefined): number {
    return publishedMobileBuild(manifest).versionCode;
}

export function createMobilePrerelease(channel: MobileReleaseChannel, target: string): Promise<void> {
    const name = 'Clowdy';
    return createPrerelease({
        tag: mobileReleaseTags[channel],
        title: `${name} mobile builds`,
        notes: `Download the highest-version APK below to install ${name} for Android. The app checks this release for updates after installation. iPhone and iPad builds are available through TestFlight.`,
        target,
    });
}
