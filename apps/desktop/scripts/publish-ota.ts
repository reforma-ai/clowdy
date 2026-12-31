/**
 * OTA bundles on GitHub, for .github/workflows/release-ota.yml.
 *
 *   bun scripts/publish-ota.ts                  builds, signs, and publishes the bundle of this commit when it should go out
 *   bun scripts/publish-ota.ts --dry-run <dir>  builds and signs it into <dir> and publishes nothing
 *   bun scripts/publish-ota.ts --publish-shell-ota <dir> <commit>
 *     publishes the signed bundle from the installer release at the approved commit
 *
 * Bundles live in one permanent prerelease tagged `ota` (a prerelease never becomes Latest, which the shell updater
 * follows): `bundle-<version>.tar.gz` files and one signed `manifest.json` naming the newest. Publishing uploads the
 * archive, then replaces the manifest. The release workflows retain the current and previous archive after publication.
 * The app installs a bundle only on a shell at least `minShell`; so a bundle goes out only when that
 * shell is released and has not changed since (`SHELL_PATHS`), or an older shell would get code that needs a newer one.
 *
 * `CLOWDY_OTA_SIGNING_KEY` is the Ed25519 private key (PKCS#8 PEM); `CLOWDY_OTA_PUBLIC_KEY` must be its public half, the
 * key every shell has baked in. Without both nothing is published: shells built without the key ignore OTA bundles.
 */

import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { isVersionAheadOf } from '@clowdy/lib/semver';
import { PROTOCOL_VERSION } from '@clowdy/protocol';

import { validateReleaseSource } from '../../daemon/server/auto-update-setting';
import { MANIFEST_FILE, openManifest, parseManifest, sha256, signManifest } from '../src/main/bundleManifest';
import { readTar, tarSize } from '../src/main/tar';
import {
    createPrerelease,
    downloadAsset,
    downloadAssetTo,
    listReleases,
    type Release,
    releaseAssets,
    uploadAssets,
} from './github';
import { buildServers, signServers } from './publish-ota-server';
import { newestShell, shellTag } from './release-shell';

import type { ReleaseSource } from '../../daemon/server/auto-update-setting';
import type { BundleInfo } from '../src/main/bundle';

const run = promisify(execFile);
// Not `import.meta.dir`: Vitest loads this file in Node.
const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopRoot, '../..');

function devChannel(): boolean {
    const channel = process.env.CLOWDY_RELEASE_CHANNEL;
    if (channel !== undefined && channel !== 'dev') throw new Error('Invalid release channel');
    return channel === 'dev';
}

function otaTag(): string {
    return devChannel() ? 'ota-dev' : 'ota';
}
function serverTag(version: number): string {
    return `server-${devChannel() ? 'dev-' : ''}${version}`;
}

/**
 * What the shell ships, relative to the repository: a change here since the shell's release means a bundle built now
 * may need a newer shell. The two package files are what the main process inlines and a bundle's daemon or renderer
 * relies on too: the daemon's data folder and the themes main accepts. Two values are compared apart, because their
 * files change for bundles all the time: the Bun the shell ships (`packageManager` in the root package.json) and
 * `PROTOCOL_VERSION`, the one protocol the shell's main process speaks.
 */
export const SHELL_PATHS = [
    'apps/desktop/src/main',
    'apps/desktop/src/preload',
    'apps/desktop/src/shared',
    'packages/app/src/bridge',
    'apps/desktop/build',
    'apps/desktop/native',
    'apps/desktop/scripts/native-scroll.ts',
    'apps/desktop/scripts/native-live-activity.ts',
    'apps/desktop/scripts/island-marks.tsx',
    'apps/desktop/electron-builder.ts',
    'apps/desktop/package.json',
    'apps/desktop/scripts/build.ts',
    'apps/desktop/scripts/bun-runtime.ts',
    'apps/desktop/scripts/ripgrep.ts',
    'apps/desktop/scripts/rtk.ts',
    'apps/desktop/scripts/speech-runtime.ts',
    'apps/desktop/scripts/main-bundle.ts',
    'packages/protocol/src/paths.ts',
    'packages/constants/src/theme.ts',
    // Main messages and their compiler/runtime are inlined into the installed shell.
    'packages/i18n/messages/main',
    'packages/i18n/src/index.ts',
    'packages/i18n/src/locale.ts',
    'packages/i18n/project.inlang',
    'packages/i18n/package.json',
];

const PROTOCOL_SOURCE = 'packages/protocol/src/api.ts';

export const desktopReleaseInputs = [
    'apps/desktop',
    'apps/daemon',
    'apps/web',
    'packages',
    'package.json',
    'bun.lock',
    'bunfig.toml',
    'postcss.config.mjs',
    'scripts/observing-components.ts',
    'scripts/opendil-runtime.ts',
];

export type OtaDecision = { decision: 'publish' | 'mirror' | 'skip'; reason: string };

export interface OtaDecisionInput {
    bundle: BundleInfo;
    releases: readonly Release[];
    /** Whether the shell's files changed between `v<minShell>` and this commit; undefined when that tag does not exist. */
    shellChanged: boolean | undefined;
    /** The version in the published manifest, or null when none is published. */
    published: number | null;
    /** Keep this released shell's Linux packages available even when the OTA feed has advanced. */
    mirrorShellPackages?: boolean;
}

export function decideOta({
    bundle,
    releases,
    shellChanged,
    published,
    mirrorShellPackages,
}: OtaDecisionInput): OtaDecision {
    const skip = (reason: string): OtaDecision => ({ decision: 'skip', reason });
    const shell = newestShell(releases);
    const tag = shellTag(bundle.minShell);

    if (shell === null) return skip('No shell is released yet; the first release carries this bundle');

    if (isVersionAheadOf(bundle.minShell, shell))
        return skip(`Shell ${bundle.minShell} is not released yet; its release carries bundle ${bundle.version}`);

    if (shellChanged === undefined) return skip(`There is no tag ${tag} to compare the shell with`);

    if (shellChanged)
        return skip(
            `The shell changed since ${tag}: raise its version in apps/desktop/package.json, and its release carries bundle ${bundle.version}`
        );

    if (published !== null && published >= bundle.version) {
        if (mirrorShellPackages) {
            return {
                decision: 'mirror',
                reason: `Keeping OTA ${published} and making Linux bundle ${bundle.version} available`,
            };
        }
        return skip(`Bundle ${published} is out already`);
    }

    return { decision: 'publish', reason: `Publishing bundle ${bundle.version} for shells from ${bundle.minShell}` };
}

async function git(args: string[], cwd = repoRoot): Promise<{ code: number; stdout: string }> {
    try {
        return { code: 0, stdout: (await run('git', args, { cwd })).stdout };
    } catch (error) {
        return { code: (error as { code?: number }).code ?? 1, stdout: '' };
    }
}

async function protocolAt(ref: string, root = repoRoot): Promise<number> {
    const source = await git(['show', `${ref}:${PROTOCOL_SOURCE}`], root);
    const declared = /^export const PROTOCOL_VERSION\b[^=]*=\s*(\d+)/m.exec(source.stdout)?.[1];
    if (declared === undefined) throw new Error(`No PROTOCOL_VERSION in ${PROTOCOL_SOURCE} at ${ref}`);
    return Number(declared);
}

/**
 * Whether what the shell ships changed between its release tag and HEAD of the repository at `root`; undefined without
 * the tag.
 */
export async function shellChangedSince(tag: string, root = repoRoot, revision = 'HEAD'): Promise<boolean | undefined> {
    const fileAt = async (ref: string, file: string) => (await git(['show', `${ref}:${file}`], root)).stdout;
    const bunAt = async (ref: string) =>
        (JSON.parse((await fileAt(ref, 'package.json')) || '{}') as { packageManager?: string }).packageManager;
    // Other lockfile entries affect the OTA bundle, not the shell. Only the headers used to compile the addon matter here.
    const nativeHeadersAt = async (ref: string) =>
        /^ {4}"node-api-headers": .+$/m.exec(await fileAt(ref, 'bun.lock'))?.[0];

    if ((await git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], root)).code !== 0) return undefined;

    if ((await git(['diff', '--quiet', tag, revision, '--', ...SHELL_PATHS], root)).code !== 0) return true;

    return (
        (await bunAt(tag)) !== (await bunAt(revision)) ||
        (await protocolAt(tag, root)) !== (await protocolAt(revision, root)) ||
        (await nativeHeadersAt(tag)) !== (await nativeHeadersAt(revision))
    );
}

async function publishedVersion(): Promise<number | null> {
    const signed = await downloadAsset(otaTag(), MANIFEST_FILE);

    if (signed === undefined) return null;

    return parseManifest((JSON.parse(signed) as { body: string }).body).version;
}

/** Authenticate the moving server announcement before deciding whether it may advance. */
export function shouldAdvanceServerAnnouncement(
    signed: string | undefined,
    publicKey: string,
    version: number,
    protocol: number
): boolean {
    if (signed === undefined) return true;
    const current = openManifest(signed, publicKey);
    if (current.version === version && current.protocol !== protocol)
        throw new Error('Server announcement protocol conflicts with this version');
    return current.version < version;
}

/** Called only after committing or byte-verifying all immutable server assets. */
export async function publishServerAnnouncement(
    manifestFile: string,
    publicKey: string,
    version: number,
    protocol: number,
    target: string
): Promise<void> {
    const candidate = openManifest(await readFile(manifestFile, 'utf8'), publicKey);
    if (candidate.version !== version || candidate.protocol !== protocol)
        throw new Error('Server announcement does not match the prepared release');
    const tag = 'server-dev';
    const current = await downloadAsset(tag, MANIFEST_FILE);
    if (!shouldAdvanceServerAnnouncement(current, publicKey, version, protocol)) return;
    if ((await releaseAssets(tag)) === undefined)
        await createPrerelease({
            tag,
            title: 'Dev server updates',
            notes: 'Signed discovery for immutable Dev Linux server packages',
            target,
        });
    await uploadAssets(tag, [manifestFile], true);
}

/** The private key, checked against the public key the shells carry. */
function signingKeys(): { privateKey: string; publicKey: string } | undefined {
    const privateKey = process.env.CLOWDY_OTA_SIGNING_KEY ?? '';

    if (!privateKey) return undefined;

    const derived = createPublicKey(createPrivateKey(privateKey));

    if (derived.asymmetricKeyType !== 'ed25519')
        throw new Error(`CLOWDY_OTA_SIGNING_KEY must be an Ed25519 key, got ${derived.asymmetricKeyType}`);

    const publicKey = derived.export({ type: 'spki', format: 'pem' }).toString();
    const baked = process.env.CLOWDY_OTA_PUBLIC_KEY;

    if (baked && createPublicKey(baked).export({ type: 'spki', format: 'pem' }).toString() !== publicKey) {
        throw new Error(
            'CLOWDY_OTA_SIGNING_KEY does not match CLOWDY_OTA_PUBLIC_KEY, which the shells check bundles with'
        );
    }

    return { privateKey, publicKey };
}

/** Validate the complete artifact as the shell will consume it before publishing any installer. */
export async function verifyBootstrap(
    dir: string,
    publicKey: string,
    shellVersion: string,
    protocol = PROTOCOL_VERSION
): Promise<string> {
    const manifest = openManifest(await readFile(path.join(dir, MANIFEST_FILE), 'utf8'), publicKey);

    if (
        manifest.minShell !== shellVersion ||
        manifest.protocol !== protocol ||
        manifest.archive.name !== `bundle-${manifest.version}.tar.gz`
    )
        throw new Error('Incompatible bootstrap bundle');

    const required = [
        'renderer/index.html',
        'daemon/main.js',
        'daemon/mcp-stdio.js',
        'daemon/clowdy.js',
        'system-skills/.claude-plugin/plugin.json',
    ];
    if (
        required.some(file => !manifest.files[file]) ||
        !Object.keys(manifest.files).some(file => file.startsWith('system-skills/skills/'))
    ) {
        throw new Error('Bootstrap bundle is missing required files');
    }

    const archive = await readFile(path.join(dir, manifest.archive.name));
    if (archive.length !== manifest.archive.size || sha256(archive) !== manifest.archive.sha256)
        throw new Error('Bootstrap archive does not match its manifest');
    const expected = new Map(Object.entries(manifest.files));
    const entries = readTar(
        gunzipSync(archive, { maxOutputLength: tarSize([...expected.values()].map(file => file.size)) })
    );
    for (const entry of entries) {
        const file = expected.get(entry.path);
        if (!file || entry.data.length !== file.size || sha256(entry.data) !== file.sha256)
            throw new Error('Bootstrap archive contains an invalid file');
        expected.delete(entry.path);
    }
    if (expected.size) throw new Error('Bootstrap archive is missing files');
    return manifest.archive.name;
}

/** What the Linux packages of this run carry. The key of the other channel lets a server switch to it. */
export function releaseSource(): ReleaseSource {
    const repo = process.env.CLOWDY_RELEASE_REPO;
    const publicKey = process.env.CLOWDY_OTA_PUBLIC_KEY;
    if (!repo || !publicKey) throw new Error('CLOWDY_RELEASE_REPO and CLOWDY_OTA_PUBLIC_KEY are required');
    const isDev = devChannel();
    const otherPublicKey = isDev ? process.env.CLOWDY_STABLE_OTA_PUBLIC_KEY : process.env.CLOWDY_DEV_OTA_PUBLIC_KEY;
    return validateReleaseSource({
        repo,
        publicKey,
        ...(isDev ? { channel: 'dev' } : {}),
        ...(otherPublicKey ? { otherPublicKey } : {}),
    });
}

async function prepareBootstrap(outdir: string, source?: ReleaseSource): Promise<void> {
    if (process.env.CLOWDY_OTA_SIGNING_KEY) throw new Error('Build must run without the signing key');
    await mkdir(outdir, { recursive: true });
    const { buildOtaBundle } = await import('./bundle');
    const { manifest } = await buildOtaBundle(outdir);
    await writeFile(path.join(outdir, '.bootstrap-unsigned.json'), JSON.stringify(manifest));
    await buildServers(outdir, manifest.version, manifest.protocol, source);
}

async function signBootstrap(outdir: string, testKeys?: { privateKey: string; publicKey: string }): Promise<void> {
    const source = testKeys ? undefined : releaseSource();
    const keys = testKeys ?? signingKeys();
    if (!keys) throw new Error('CLOWDY_OTA_SIGNING_KEY is required');
    const manifest = parseManifest(await readFile(path.join(outdir, '.bootstrap-unsigned.json'), 'utf8'));
    await writeFile(path.join(outdir, MANIFEST_FILE), JSON.stringify(signManifest(manifest, keys.privateKey)));
    const { version } = JSON.parse(await readFile(path.join(desktopRoot, 'package.json'), 'utf8')) as {
        version: string;
    };
    await verifyBootstrap(outdir, keys.publicKey, version);
    await signServers(outdir, manifest.version, manifest.protocol, keys.privateKey, keys.publicKey, source);
    console.log(`Verified bootstrap ${manifest.version}`);
}

async function releasedShellBundle(revision: string): Promise<BundleInfo> {
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('The released shell requires a full commit SHA');
    const { bundleVersion } = await import('./bundle');
    const [pkg, version, protocol] = await Promise.all([
        git(['show', `${revision}:apps/desktop/package.json`]),
        bundleVersion(revision),
        protocolAt(revision),
    ]);
    const { version: minShell } = JSON.parse(pkg.stdout) as { version: string };
    const tag = await git(['rev-parse', '--verify', `refs/tags/${shellTag(minShell)}^{commit}`]);
    if (tag.stdout.trim() !== revision)
        throw new Error('The published shell tag does not identify the approved commit');
    return { minShell, version, protocol };
}

async function publish(outdir: string, shellRevision?: string): Promise<void> {
    const source = releaseSource();
    const { publicKey } = source;
    if (process.env.CLOWDY_OTA_SIGNING_KEY) throw new Error('Publishing must run without the signing key');

    if (shellRevision && devChannel()) throw new Error('A released shell belongs to Stable OTA');
    const bundle = shellRevision
        ? await releasedShellBundle(shellRevision)
        : await (await import('./bundle')).bundleInfo();
    const result = decideOta({
        bundle,
        releases: await listReleases(),
        shellChanged: await shellChangedSince(shellTag(bundle.minShell), repoRoot, shellRevision),
        published: await publishedVersion(),
        mirrorShellPackages: shellRevision !== undefined,
    });

    if (result.decision === 'skip' && !devChannel()) {
        console.log(`::notice title=No OTA bundle::${result.reason}`);

        return;
    }

    console.log(result.reason);

    const archiveName = await verifyBootstrap(outdir, publicKey, bundle.minShell, bundle.protocol);
    const manifest = openManifest(await readFile(path.join(outdir, MANIFEST_FILE), 'utf8'), publicKey);
    if (manifest.version !== bundle.version || manifest.protocol !== bundle.protocol)
        throw new Error('Prepared bundle does not match this commit');
    const archive = path.join(outdir, archiveName);
    const manifestFile = path.join(outdir, MANIFEST_FILE);
    const { openServers } = await import('./publish-ota-server');
    const serverFiles = await openServers(outdir, publicKey, manifest.version, manifest.protocol, source);
    const target = shellRevision ?? (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const OTA_TAG = otaTag();

    if (result.decision === 'publish' && (await releaseAssets(OTA_TAG)) === undefined) {
        await createPrerelease({
            tag: OTA_TAG,
            title: 'OTA bundles',
            notes: 'Renderer and daemon updates the app installs by itself. Download the app from the release marked Latest.',
            target,
        });
    }

    // One server release per bundle avoids exhausting a single release's asset limit.
    const serverReleaseTag = serverTag(manifest.version);
    if ((await releaseAssets(serverReleaseTag)) === undefined) {
        await createPrerelease({
            tag: serverReleaseTag,
            title: `Server bundle ${manifest.version}`,
            notes: 'Linux server packages for this desktop bundle.',
            target,
        });
    }
    // A retry may reuse only byte-identical files. The release workflows prune superseded assets after publication.
    for (const [tag, file] of [
        ...(result.decision === 'publish' ? [[OTA_TAG, archive] as const] : []),
        ...serverFiles.map(file => [serverReleaseTag, file] as const),
    ]) {
        if (((await releaseAssets(tag)) ?? []).includes(path.basename(file))) {
            const existing = await mkdtemp(path.join(tmpdir(), 'clowdy-ota-existing-'));
            try {
                await downloadAssetTo(tag, path.basename(file), existing);
                if (sha256(await readFile(path.join(existing, path.basename(file)))) !== sha256(await readFile(file))) {
                    throw new Error(`Asset ${path.basename(file)} already exists with different contents`);
                }
            } finally {
                await rm(existing, { recursive: true, force: true });
            }
        } else await uploadAssets(tag, [file]);
    }
    // Announce only after every immutable Linux asset is uploaded or verified byte-for-byte.
    // Re-read immediately before advancing: an old or retried run must never lower the server feed.
    if (devChannel())
        await publishServerAnnouncement(manifestFile, publicKey, manifest.version, manifest.protocol, target);
    if (result.decision === 'publish') await uploadAssets(OTA_TAG, [manifestFile], true);
    else console.log(`Desktop OTA skipped: ${result.reason}`);

    console.log(`Published bundle ${bundle.version}`);
}

/** A local build with a throwaway key generated only after building. */
async function dryRun(outdir: string): Promise<void> {
    await prepareBootstrap(outdir);
    const pair = generateKeyPairSync('ed25519');
    const keys = {
        privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    };
    await signBootstrap(outdir, keys);
    await writeFile(path.join(outdir, 'test-public-key.pem'), keys.publicKey);
}

if (import.meta.main) {
    const [flag, dir, revision] = process.argv.slice(2);

    if (flag === '--check-dev') {
        if (!devChannel()) throw new Error('Dev channel required');
        const version = await (await import('./bundle')).bundleVersion();
        const tag = serverTag(version);
        const existing = await releaseAssets(tag);
        if (existing !== undefined) {
            const released = await git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
            const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
            if (released.code !== 0 || released.stdout.trim() !== head)
                throw new Error(`Immutable release ${tag} does not target this checkout revision`);
        }
        const bundle = await (await import('./bundle')).bundleInfo();
        const published = await publishedVersion();
        const decision = decideOta({
            bundle,
            releases: await listReleases(),
            shellChanged: await shellChangedSince(shellTag(bundle.minShell)),
            published,
        });
        const announcement = await downloadAsset('server-dev', MANIFEST_FILE);
        const publicKey = releaseSource().publicKey;
        const previous = announcement ? openManifest(announcement, publicKey).version : undefined;
        let inputsUnchanged = false;
        if (previous !== undefined && previous < version) {
            const prior = await git(['rev-parse', '--verify', `refs/tags/server-dev-${previous}^{commit}`]);
            if (prior.code === 0) {
                const base = prior.stdout.trim();
                inputsUnchanged =
                    (await git(['merge-base', '--is-ancestor', base, 'HEAD'])).code === 0 &&
                    (await git(['diff', '--quiet', base, 'HEAD', '--', ...desktopReleaseInputs])).code === 0;
            }
        }
        const complete =
            decision.decision === 'skip' &&
            !shouldAdvanceServerAnnouncement(announcement, publicKey, version, bundle.protocol) &&
            existing !== undefined &&
            [
                `server-manifest-${version}.json`,
                `clowdy-server-${version}-linux-x64.tar.gz`,
                `clowdy-server-${version}-linux-arm64.tar.gz`,
            ].every(name => existing.includes(name));
        // The last server announcement can be ahead of desktop OTA while a new shell is pending.
        const desktopCurrent = decision.decision === 'skip' || (previous !== undefined && published === previous);
        const skipBuild = complete || (inputsUnchanged && desktopCurrent);
        if (skipBuild && !complete) console.log('Desktop and Linux release inputs are unchanged since Nightly');
        if (process.env.GITHUB_OUTPUT)
            await writeFile(process.env.GITHUB_OUTPUT, `build=${!skipBuild}\n`, { flag: 'a' });
    } else if (flag === '--prepare-bootstrap' && dir) await prepareBootstrap(path.resolve(dir), releaseSource());
    else if (flag === '--sign-bootstrap' && dir) await signBootstrap(path.resolve(dir));
    else if (flag === '--dry-run' && dir) await dryRun(path.resolve(dir));
    else if (flag === '--publish-prepared' && dir) await publish(path.resolve(dir));
    else if (flag === '--publish-shell-ota' && dir && revision) await publish(path.resolve(dir), revision);
    else {
        console.error(
            'Usage: bun scripts/publish-ota.ts [--dry-run <dir> | --prepare-bootstrap <dir> | --sign-bootstrap <dir> | --publish-prepared <dir> | --publish-shell-ota <dir> <commit>]'
        );
        process.exit(1);
    }
}
