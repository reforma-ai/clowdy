import { isVersionAheadOf } from '@clowdy/lib/semver';

import { MANIFEST_FILE, openManifest } from '../src/main/bundleManifest';
import { openServerManifest, serverManifestName } from '../src/main/serverManifest';
import {
    deleteAsset,
    deleteRelease,
    downloadAsset,
    latestReleaseTag,
    listReleases,
    releaseAssetDetails,
} from './github';

import type { Release } from './github';

type Channel = 'stable' | 'nightly';
type DesktopFeed = 'ota' | 'ota-dev';

interface VersionedFile {
    name: string;
    version: number;
}

interface RetentionPlan {
    releases: string[];
    assets: { tag: DesktopFeed; name: string }[];
}

const installers = ['Clowdy-Setup.exe', 'Clowdy-arm64.dmg', 'Clowdy-x64.dmg'];
const architectures = ['arm64', 'x64'];

function versionedFiles(names: string[], pattern: RegExp): VersionedFile[] {
    return names
        .flatMap(name => {
            const version = Number(pattern.exec(name)?.[1]);
            return Number.isSafeInteger(version) && version > 0 ? [{ name, version }] : [];
        })
        .sort((a, b) => b.version - a.version);
}

async function desktopFeedPlan(tag: DesktopFeed, publicKey: string, optional = false) {
    const assets = await releaseAssetDetails(tag);
    if (!assets && optional) return undefined;

    const signed = await downloadAsset(tag, MANIFEST_FILE);
    if (!signed) throw new Error(`Missing ${tag}/${MANIFEST_FILE}`);
    const manifest = openManifest(signed, publicKey);
    const files = (assets ?? []).filter(asset => asset.state === 'uploaded' && asset.size > 0);
    if (
        manifest.archive.name !== `bundle-${manifest.version}.tar.gz` ||
        !files.some(asset => asset.name === manifest.archive.name && asset.size === manifest.archive.size)
    ) {
        throw new Error(`The current bundle in ${tag} is unavailable`);
    }

    const previous = versionedFiles(
        files.map(asset => asset.name),
        /^bundle-([1-9]\d*)\.tar\.gz$/
    ).filter(bundle => bundle.version < manifest.version);
    return {
        current: manifest.version,
        protocol: manifest.protocol,
        previous: previous[0]?.version,
        remove: previous.slice(1).map(({ name }) => ({ tag, name })),
    };
}

function serverFiles(version: number): string[] {
    return [serverManifestName(version), ...architectures.map(arch => `clowdy-server-${version}-linux-${arch}.tar.gz`)];
}

async function serverBundleAvailable(pkg: VersionedFile, publicKey: string, protocol?: number): Promise<boolean> {
    const manifestName = serverManifestName(pkg.version);
    const [assets, signed] = await Promise.all([releaseAssetDetails(pkg.name), downloadAsset(pkg.name, manifestName)]);
    if (!signed || !assets?.some(asset => asset.name === manifestName && asset.state === 'uploaded')) return false;

    try {
        const expectedProtocol = protocol ?? JSON.parse(JSON.parse(signed).body).protocol;
        const manifest = openServerManifest(signed, publicKey, pkg.version, expectedProtocol);
        return Object.values(manifest.archives).every(archive =>
            assets.some(
                asset => asset.name === archive.name && asset.state === 'uploaded' && asset.size === archive.size
            )
        );
    } catch {
        // An older package can use a different key. Its release remains available if no previous bundle can be verified.
        return false;
    }
}

async function filterOwnedReleases<T extends { name: string }>(
    candidates: T[],
    isOwned: (candidate: T, assets: string[]) => boolean | Promise<boolean>
): Promise<string[]> {
    const verified = await Promise.all(
        candidates.map(async candidate => {
            const assets = await releaseAssetDetails(candidate.name);
            return assets &&
                (await isOwned(
                    candidate,
                    assets.map(asset => asset.name)
                ))
                ? candidate.name
                : undefined;
        })
    );
    return verified.filter((name): name is string => name !== undefined);
}

async function serverReleasePlan(
    releases: Release[],
    channel: Channel,
    current: number,
    protocol: number,
    publicKey: string,
    referenced: number[] = []
): Promise<string[]> {
    const pattern = channel === 'stable' ? /^server-([1-9]\d*)$/ : /^server-dev-([1-9]\d*)$/;
    const names = releases.filter(release => release.isPrerelease && !release.isDraft).map(release => release.tagName);
    const packages = versionedFiles(names, pattern);
    const active = packages.find(pkg => pkg.version === current);
    if (!active || !(await serverBundleAvailable(active, publicKey, protocol))) {
        throw new Error(`The current ${channel} Linux bundle ${current} is unavailable`);
    }

    const previous = packages.filter(pkg => pkg.version < current);
    const keep = new Set(referenced);
    for (const pkg of previous) {
        if (!(await serverBundleAvailable(pkg, publicKey))) continue;
        keep.add(pkg.version);
        return filterOwnedReleases(
            previous.filter(candidate => !keep.has(candidate.version)),
            (candidate, assets) =>
                assets.length > 0 && assets.every(name => serverFiles(candidate.version).includes(name))
        );
    }
    // Preserve the older records for recovery if none can be confirmed as a usable previous package.
    return [];
}

async function shellBootstrap(tag: string, publicKey: string) {
    const [assets, signed] = await Promise.all([releaseAssetDetails(tag), downloadAsset(tag, MANIFEST_FILE)]);
    if (!signed || !assets) return undefined;

    try {
        const manifest = openManifest(signed, publicKey);
        const uploaded = assets.filter(asset => asset.state === 'uploaded' && asset.size > 0);
        if (
            manifest.minShell === tag.slice(1) &&
            manifest.archive.name === `bundle-${manifest.version}.tar.gz` &&
            uploaded.some(asset => asset.name === manifest.archive.name && asset.size === manifest.archive.size) &&
            installers.every(name => uploaded.some(asset => asset.name === name)) &&
            architectures.every(arch => uploaded.some(asset => asset.name === `clowdy-${tag.slice(1)}-${arch}.nsis.7z`))
        ) {
            return manifest;
        }
    } catch {
        // Leave the older shell releases alone when their bootstrap cannot be verified.
    }
    return undefined;
}

async function ownsShellRelease(name: string, assets: string[], publicKey: string): Promise<boolean> {
    const version = name.slice(1);
    const known = new Set([
        ...installers,
        'latest.yml',
        'latest-mac.yml',
        MANIFEST_FILE,
        ...architectures.flatMap(arch => [
            `Clowdy-${version}-${arch}.zip`,
            `Clowdy-${version}-${arch}.zip.blockmap`,
            `clowdy-${version}-${arch}.nsis.7z`,
        ]),
    ]);
    if (!assets.some(asset => installers.includes(asset))) return false;
    const bundles = versionedFiles(assets, /^bundle-([1-9]\d*)\.tar\.gz$/);
    if (bundles.length > 1) return false;
    const [bundle] = bundles;
    if (bundle) {
        const signed = await downloadAsset(name, MANIFEST_FILE);
        if (!signed) return false;
        try {
            const manifest = openManifest(signed, publicKey);
            if (
                manifest.minShell !== version ||
                manifest.archive.name !== bundle.name ||
                manifest.version !== bundle.version
            )
                return false;
        } catch {
            return false;
        }
        for (const asset of [bundle.name, ...serverFiles(bundle.version)]) known.add(asset);
    }
    return assets.every(asset => known.has(asset));
}

async function shellReleasePlan(releases: Release[], publicKey: string) {
    const latest = await latestReleaseTag();
    const shells = releases.filter(
        release =>
            !release.isDraft &&
            !release.isPrerelease &&
            /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(release.tagName)
    );
    if (!shells.some(release => release.tagName === latest))
        throw new Error('GitHub Latest is not a published Clowdy shell');

    const bootstrap = await shellBootstrap(latest, publicKey);
    if (!bootstrap) throw new Error('The current shell installer or its signed bootstrap is unavailable');

    let mirror: number | undefined;
    if (!(await serverBundleAvailable({ name: latest, version: bootstrap.version }, publicKey, bootstrap.protocol))) {
        const versioned = { name: `server-${bootstrap.version}`, version: bootstrap.version };
        if (!(await serverBundleAvailable(versioned, publicKey, bootstrap.protocol))) {
            throw new Error('The current shell does not have a usable Linux package');
        }
        mirror = bootstrap.version;
    }

    const candidates = shells
        .map(release => release.tagName)
        .filter(tag => isVersionAheadOf(latest.slice(1), tag.slice(1)))
        .sort((a, b) => (isVersionAheadOf(a.slice(1), b.slice(1)) ? -1 : 1));
    if (candidates.length === 0 || !(await shellBootstrap(candidates[0], publicKey))) return { remove: [], mirror };

    const remove = await filterOwnedReleases(
        candidates.slice(1).map(name => ({ name })),
        ({ name }, assets) => ownsShellRelease(name, assets, publicKey)
    );
    return { remove, mirror };
}

export async function planReleaseRetention(channel: Channel, publicKey: string): Promise<RetentionPlan> {
    const releases = await listReleases();
    if (channel === 'stable') {
        const [desktop, shells] = await Promise.all([
            desktopFeedPlan('ota', publicKey),
            shellReleasePlan(releases, publicKey),
        ]);
        if (!desktop) throw new Error('No Stable OTA release to retain');

        const referenced = [desktop.previous, shells.mirror].filter(
            (version): version is number => version !== undefined
        );
        const servers = await serverReleasePlan(
            releases,
            channel,
            desktop.current,
            desktop.protocol,
            publicKey,
            referenced
        );
        return { releases: [...shells.remove, ...servers], assets: desktop.remove };
    }

    const [desktop, signed] = await Promise.all([
        desktopFeedPlan('ota-dev', publicKey, true),
        downloadAsset('server-dev', MANIFEST_FILE),
    ]);
    if (!signed) throw new Error('No Nightly Linux announcement to retain');
    const { version, protocol } = openManifest(signed, publicKey);
    const servers = await serverReleasePlan(releases, channel, version, protocol, publicKey);
    return { releases: servers, assets: desktop?.remove ?? [] };
}

export async function retainReleases(channel: Channel, publicKey: string, apply = false): Promise<void> {
    const plan = await planReleaseRetention(channel, publicKey);
    for (const asset of plan.assets) {
        console.log(`${apply ? 'Removing' : 'Would remove'} ${asset.tag}/${asset.name}`);
        if (apply) await deleteAsset(asset.tag, asset.name);
    }
    for (const tag of plan.releases) {
        console.log(`${apply ? 'Removing' : 'Would remove'} release ${tag}`);
        if (apply) await deleteRelease(tag);
    }
    const count = plan.releases.length + plan.assets.length;
    console.log(
        count ? `${count} superseded ${channel} releases or assets` : `No superseded ${channel} releases or assets`
    );
}

if (import.meta.main) {
    const [channel, flag, ...rest] = process.argv.slice(2);
    if ((channel !== 'stable' && channel !== 'nightly') || (flag && flag !== '--apply') || rest.length > 0) {
        throw new Error('Usage: bun apps/desktop/scripts/release-retention.ts <stable|nightly> [--apply]');
    }
    if (
        flag === '--apply' &&
        (process.env.GITHUB_ACTIONS !== 'true' ||
            process.env.GITHUB_REF !== 'refs/heads/main' ||
            process.env.GITHUB_REPOSITORY !== 'reforma-ai/clowdy')
    ) {
        throw new Error('Release retention can apply only from the Clowdy main release workflows');
    }
    const variable = channel === 'stable' ? 'CLOWDY_OTA_PUBLIC_KEY' : 'CLOWDY_DEV_OTA_PUBLIC_KEY';
    const publicKey = process.env[variable];
    if (!publicKey) throw new Error(`Set ${variable} to verify the active release announcements`);

    await retainReleases(channel, publicKey, flag === '--apply');
}
