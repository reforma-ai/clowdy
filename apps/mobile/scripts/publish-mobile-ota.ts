/**
 * Privilege-separated Mobile Web OTA release: --check-dev, --prepare <dir>, --sign <dir>, --publish <dir>,
 * or --dry-run <dir>. Prepare and publish never receive the private release key.
 * A feed may precede its required shell: clients enforce minShell and wait for that shell to ship.
 */
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import {
    mobileShellDependencyInputs,
    mobileShellReleaseInputs,
    mobileWebReleaseInputs,
} from '../../../scripts/mobile-release-inputs';
import {
    createPrerelease,
    deleteAsset,
    downloadAsset,
    downloadAssetTo,
    releaseAssetDetails,
    releaseAssets,
    uploadAssets,
} from '../../desktop/scripts/github';
import {
    isMobileBundlePath,
    MOBILE_OTA_MANIFEST_FILE,
    mobileBundleArchiveName,
    mobileOtaTag,
    openMobileManifest,
    parseMobileManifest,
    sha256,
    signMobileManifest,
} from './mobile-ota-manifest';
import { androidManifest, mobileReleaseTag, testFlightManifest } from './release-channel';

import type { MobileManifest, MobileOtaChannel } from './mobile-ota-manifest';

const run = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const unsignedFile = '.mobile-ota-unsigned.json';
const maxFiles = 5000;
const maxFileSize = 32 * 1024 * 1024;
const maxTotalSize = 128 * 1024 * 1024;

async function git(args: string[], cwd = repoRoot): Promise<string> {
    return (await run('git', args, { cwd })).stdout.trim();
}

export function crc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
}

type ZipFile = { name: string; data: Buffer };

/** Standard ZIP32, UTF-8 names, raw DEFLATE, fixed DOS epoch, no extra fields or OS attributes. */
export function writeMobileZip(files: ZipFile[]): Buffer {
    const local: Buffer[] = [];
    const central: Buffer[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let total = 0;
    if (files.length === 0 || files.length > maxFiles) throw new Error('Invalid ZIP entry count');
    for (const file of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        total += file.data.length;
        if (!isMobileBundlePath(file.name) || seen.has(file.name)) throw new Error('Invalid ZIP path');
        if (file.data.length > maxFileSize || total > maxTotalSize) throw new Error('ZIP size limit exceeded');
        seen.add(file.name);
        const name = Buffer.from(file.name, 'utf8');
        if (name.length > 0xffff) throw new Error('ZIP path too long');
        const compressed = deflateRawSync(file.data);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(0x800, 6);
        header.writeUInt16LE(8, 8);
        header.writeUInt16LE(0x21, 12);
        header.writeUInt32LE(crc32(file.data), 14);
        header.writeUInt32LE(compressed.length, 18);
        header.writeUInt32LE(file.data.length, 22);
        header.writeUInt16LE(name.length, 26);
        local.push(header, name, compressed);
        const directory = Buffer.alloc(46);
        directory.writeUInt32LE(0x02014b50, 0);
        directory.writeUInt16LE(20, 4);
        header.copy(directory, 6, 4, 30);
        directory.writeUInt32LE(offset, 42);
        central.push(directory, name);
        offset += header.length + name.length + compressed.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, directory, end]);
}

/** Verify both ZIP indexes, CRC, exact membership, sizes and hashes before trusting any entry. */
export function verifyMobileZip(archive: Buffer, manifest: MobileManifest): void {
    if (archive.length !== manifest.archive.size || sha256(archive) !== manifest.archive.sha256)
        throw new Error('Mobile archive hash or size mismatch');
    const end = archive.length - 22;
    if (end < 0 || archive.readUInt32LE(end) !== 0x06054b50) throw new Error('Invalid ZIP end record');
    const count = archive.readUInt16LE(end + 10);
    const centralSize = archive.readUInt32LE(end + 12);
    const centralStart = archive.readUInt32LE(end + 16);
    if (
        count === 0 ||
        count > maxFiles ||
        count !== Object.keys(manifest.files).length ||
        archive.readUInt32LE(end + 4) !== 0 ||
        archive.readUInt16LE(end + 8) !== count ||
        archive.readUInt16LE(end + 20) !== 0 ||
        centralStart + centralSize !== end
    )
        throw new Error('Invalid ZIP directory');
    const expected = new Map(Object.entries(manifest.files));
    let cursor = centralStart;
    let localOffset = 0;
    let total = 0;
    for (let index = 0; index < count; index++) {
        if (cursor + 46 > end || archive.readUInt32LE(cursor) !== 0x02014b50)
            throw new Error('Invalid ZIP central header');
        const flags = archive.readUInt16LE(cursor + 8);
        const method = archive.readUInt16LE(cursor + 10);
        const crc = archive.readUInt32LE(cursor + 16);
        const compressedSize = archive.readUInt32LE(cursor + 20);
        const size = archive.readUInt32LE(cursor + 24);
        const nameSize = archive.readUInt16LE(cursor + 28);
        const extraSize = archive.readUInt16LE(cursor + 30);
        const commentSize = archive.readUInt16LE(cursor + 32);
        const offset = archive.readUInt32LE(cursor + 42);
        const nameBytes = archive.subarray(cursor + 46, cursor + 46 + nameSize);
        const name = nameBytes.toString('utf8');
        total += size;
        if (
            cursor + 46 + nameSize + extraSize + commentSize > end ||
            !Buffer.from(name, 'utf8').equals(nameBytes) ||
            !isMobileBundlePath(name) ||
            !expected.has(name) ||
            flags !== 0x800 ||
            (method !== 8 && method !== 0) ||
            extraSize !== 0 ||
            commentSize !== 0 ||
            archive.readUInt16LE(cursor + 34) !== 0 ||
            archive.readUInt32LE(cursor + 38) !== 0 ||
            size > maxFileSize ||
            total > maxTotalSize ||
            offset !== localOffset ||
            offset + 30 > centralStart
        )
            throw new Error('Invalid ZIP entry');
        const localNameSize = archive.readUInt16LE(offset + 26);
        const dataStart = offset + 30 + localNameSize;
        if (
            archive.readUInt32LE(offset) !== 0x04034b50 ||
            !archive.subarray(offset + 4, offset + 30).equals(archive.subarray(cursor + 6, cursor + 32)) ||
            archive.readUInt16LE(offset + 28) !== 0 ||
            dataStart + compressedSize > centralStart ||
            !archive.subarray(offset + 30, dataStart).equals(nameBytes)
        )
            throw new Error('ZIP local header mismatch');
        const compressed = archive.subarray(dataStart, dataStart + compressedSize);
        const data = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
        const metadata = expected.get(name);
        if (
            data.length !== size ||
            data.length !== metadata?.size ||
            sha256(data) !== metadata.sha256 ||
            crc32(data) !== crc
        )
            throw new Error('ZIP file hash, size or CRC mismatch');
        expected.delete(name);
        localOffset = dataStart + compressedSize;
        cursor += 46 + nameSize;
    }
    if (expected.size || cursor !== end || localOffset !== centralStart) throw new Error('ZIP has unlisted data');
}

export async function prepareMobileOta(
    outdir: string,
    channel: MobileOtaChannel = 'stable',
    revision = 'HEAD',
    root = repoRoot
): Promise<MobileManifest> {
    if (process.env.CLOWDY_OTA_SIGNING_KEY) throw new Error('Prepare must run without the signing key');
    const ref = await git(['rev-parse', '--verify', `${revision}^{commit}`], root);
    const version = Number(await git(['rev-list', '--count', ref], root));
    const { version: minShell } = JSON.parse(await git(['show', `${ref}:apps/mobile/package.json`], root)) as {
        version: string;
    };
    const dist = path.join(root, 'apps/mobile/dist');
    if (!(await lstat(dist)).isDirectory()) throw new Error('Mobile dist must be a regular directory');
    const files: ZipFile[] = [];
    async function walk(dir: string, prefix = ''): Promise<void> {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            const name = prefix + entry.name;
            if (entry.isDirectory()) await walk(path.join(dir, entry.name), `${name}/`);
            else if (entry.isFile()) files.push({ name, data: await readFile(path.join(dir, entry.name)) });
            else throw new Error(`Not a regular mobile bundle file: ${name}`);
        }
    }
    await walk(dist);
    const archive = writeMobileZip(files);
    const manifest = parseMobileManifest(
        JSON.stringify({
            format: 1,
            target: 'mobile',
            channel,
            version,
            minShell,
            archive: { name: mobileBundleArchiveName(version), sha256: sha256(archive), size: archive.length },
            files: Object.fromEntries(
                files
                    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
                    .map(file => [file.name, { sha256: sha256(file.data), size: file.data.length }])
            ),
        })
    );
    verifyMobileZip(archive, manifest);
    await mkdir(outdir, { recursive: true });
    await writeFile(path.join(outdir, manifest.archive.name), archive);
    await writeFile(path.join(outdir, unsignedFile), JSON.stringify(manifest));
    return manifest;
}

export async function verifyMobileOta(outdir: string, publicKey: string): Promise<MobileManifest> {
    const raw = await readFile(path.join(outdir, MOBILE_OTA_MANIFEST_FILE), 'utf8');
    const candidate = parseMobileManifest((JSON.parse(raw) as { body: string }).body);
    const manifest = openMobileManifest(raw, publicKey, candidate.channel);
    verifyMobileZip(await readFile(path.join(outdir, manifest.archive.name)), manifest);
    return manifest;
}

export async function signMobileOta(outdir: string, privateKey: string, publicKey: string): Promise<void> {
    const manifest = parseMobileManifest(await readFile(path.join(outdir, unsignedFile), 'utf8'));
    const signed = JSON.stringify(signMobileManifest(manifest, privateKey));
    openMobileManifest(signed, publicKey, manifest.channel);
    verifyMobileZip(await readFile(path.join(outdir, manifest.archive.name)), manifest);
    await writeFile(path.join(outdir, MOBILE_OTA_MANIFEST_FILE), signed);
}

export async function publishMobileOta(outdir: string, publicKey: string): Promise<void> {
    if (process.env.CLOWDY_OTA_SIGNING_KEY) throw new Error('Publish must run without the signing key');
    const manifest = await verifyMobileOta(outdir, publicKey);
    const tag = mobileOtaTag(manifest.channel);
    const details = await releaseAssetDetails(tag);
    const starters = new Set((details ?? []).filter(asset => asset.state === 'starter').map(asset => asset.name));
    for (const name of [manifest.archive.name, MOBILE_OTA_MANIFEST_FILE]) {
        if (starters.has(name)) await deleteAsset(tag, name);
    }
    const currentRaw = starters.has(MOBILE_OTA_MANIFEST_FILE)
        ? undefined
        : await downloadAsset(tag, MOBILE_OTA_MANIFEST_FILE);
    const current = currentRaw === undefined ? undefined : openMobileManifest(currentRaw, publicKey, manifest.channel);
    if (current && current.version > manifest.version) {
        console.log(`Skipping mobile OTA ${manifest.version}: ${current.version} is already published`);
        return;
    }
    if (current?.version === manifest.version && JSON.stringify(current) !== JSON.stringify(manifest))
        throw new Error('Published mobile version has a different manifest');
    const assets = await releaseAssets(tag);
    if (assets === undefined)
        await createPrerelease({
            tag,
            title: manifest.channel === 'dev' ? 'Nightly mobile web updates' : 'Mobile web updates',
            notes: 'Signed mobile web bundles. Clients wait for minShell before installing a bundle.',
            target: await git(['rev-parse', 'HEAD']),
        });
    const archive = path.join(outdir, manifest.archive.name);
    if (assets?.includes(manifest.archive.name) && !starters.has(manifest.archive.name)) {
        const staging = await mkdtemp(path.join(tmpdir(), 'clowdy-mobile-ota-'));
        try {
            await downloadAssetTo(tag, manifest.archive.name, staging);
            if (!(await readFile(path.join(staging, manifest.archive.name))).equals(await readFile(archive)))
                throw new Error('Existing mobile archive is not byte-identical');
        } finally {
            await rm(staging, { recursive: true, force: true });
        }
    } else await uploadAssets(tag, [archive]);
    await uploadAssets(tag, [path.join(outdir, MOBILE_OTA_MANIFEST_FILE)], true);
    const older = (assets ?? [])
        .filter(name => /^mobile-bundle-[1-9]\d*\.zip$/.test(name) && Number(name.slice(14, -4)) < manifest.version)
        .sort((a, b) => Number(b.slice(14, -4)) - Number(a.slice(14, -4)));
    const previous = current && older.includes(current.archive.name) ? current.archive.name : older[0];
    for (const name of older) if (name !== previous) await deleteAsset(tag, name);
}

/** Compare the feed's commit count against this history, rebuilding conservatively if it cannot be resolved. */
export async function mobileWebChangedSince(version: number, revision = 'HEAD', root = repoRoot): Promise<boolean> {
    const headCount = Number(await git(['rev-list', '--count', revision], root));
    if (version >= headCount) return false;
    const history = (await git(['rev-list', '--first-parent', revision], root)).split('\n');
    // Commit counts decrease strictly along the first-parent chain, even when merges add many commits.
    // A binary search avoids one Git process per commit in a long-lived repository.
    let low = 0;
    let high = history.length - 1;
    while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const ref = history[middle];
        const count = Number(await git(['rev-list', '--count', ref], root));
        if (count > version) {
            low = middle + 1;
            continue;
        }
        if (count < version) {
            high = middle - 1;
            continue;
        }
        try {
            await run('git', ['diff', '--quiet', ref, revision, '--', ...mobileWebReleaseInputs], { cwd: root });
            return false;
        } catch (error) {
            if ((error as { code?: number }).code === 1) return true;
            throw error;
        }
    }
    return true;
}

/** Unresolvable published history is treated conservatively for a shell with the same version. */
async function nativeShellChanged(revision: string, platform: 'android' | 'ios', root: string): Promise<boolean> {
    try {
        if (!/^[a-f0-9]{40}$/.test(revision)) return true;
        await git(['merge-base', '--is-ancestor', revision, 'HEAD'], root);
        await git(
            [
                'diff',
                '--quiet',
                revision,
                'HEAD',
                '--',
                ...mobileShellReleaseInputs(platform).filter(
                    file => file !== 'apps/mobile/package.json' && file !== 'bun.lock'
                ),
            ],
            root
        );
        const dependencies = async (ref: string) =>
            mobileShellDependencyInputs(
                await git(['show', `${ref}:apps/mobile/package.json`], root),
                await git(['show', `${ref}:bun.lock`], root)
            );
        return (await dependencies(revision)) !== (await dependencies('HEAD'));
    } catch {
        return true;
    }
}

export async function checkDevMobileOta(root = repoRoot): Promise<boolean> {
    const raw = await downloadAsset('mobile-ota-dev', MOBILE_OTA_MANIFEST_FILE);
    // This read-only preflight has no signing privileges. Sign/publish authenticate the artifacts separately.
    const published = raw === undefined ? undefined : parseMobileManifest((JSON.parse(raw) as { body: string }).body);
    if (published && published.channel !== 'dev') throw new Error('Wrong channel in mobile-ota-dev');
    let build = published === undefined || (await mobileWebChangedSince(published.version, 'HEAD', root));
    const { version: minShell } = JSON.parse(await git(['show', 'HEAD:apps/mobile/package.json'], root)) as {
        version: string;
    };
    const receipts = await Promise.all(
        [androidManifest, testFlightManifest].map(name => downloadAsset(mobileReleaseTag, name))
    );
    const shellReceipts = receipts.map(raw =>
        raw
            ? (JSON.parse(raw) as {
                  shellVersion?: string;
                  version?: string;
                  revision?: string;
              })
            : undefined
    );
    const shellVersions = shellReceipts.map(receipt =>
        [receipt?.shellVersion, receipt?.version].find(
            version => typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)
        )
    );
    const shells = shellVersions.filter((version): version is string => version !== undefined);
    for (const [index, platform] of (['android', 'ios'] as const).entries()) {
        if (shellVersions[index] !== minShell) continue;
        const revision = shellReceipts[index]?.revision;
        if (!revision || (await nativeShellChanged(revision, platform, root))) {
            build = false;
            console.log(
                `::notice::Native mobile shell changed since ${minShell}; waiting for a new shell before publishing Nightly Mobile Web OTA`
            );
            break;
        }
    }
    const compare = (a: string, b: string): number => {
        const left = a.split('.').map(Number);
        const right = b.split('.').map(Number);
        return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
    };
    const latest = shells.sort(compare).at(-1);
    if (!latest || compare(minShell, latest) > 0)
        console.log(
            `::notice::Mobile Web OTA requires shell ${minShell}; latest published shell is ${latest ?? 'unknown'}. Publishing is allowed so it is ready when that shell ships.`
        );
    const output = process.env.GITHUB_OUTPUT;
    if (!output) throw new Error('Set GITHUB_OUTPUT');
    await appendFile(output, `build=${build}\n`);
    return build;
}

/** Local end-to-end verification uses a throwaway key, never the release signing identity. */
export async function dryRunMobileOta(
    outdir: string,
    channel: MobileOtaChannel = 'stable',
    revision = 'HEAD',
    root = repoRoot
): Promise<MobileManifest> {
    const keys = generateKeyPairSync('ed25519');
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await prepareMobileOta(outdir, channel, revision, root);
    await signMobileOta(outdir, privateKey, publicKey);
    return verifyMobileOta(outdir, publicKey);
}

if (import.meta.main) {
    const [action, outdir, ...options] = process.argv.slice(2);
    const values = new Map<string, string>();
    for (let index = 0; index < options.length; index += 2) {
        const key = options[index];
        if (!['--channel', '--revision'].includes(key) || !options[index + 1] || values.has(key))
            throw new Error('Expected --channel stable|dev or --revision <sha>');
        values.set(key, options[index + 1]);
    }
    const channel = values.get('--channel') ?? 'stable';
    if (channel !== 'stable' && channel !== 'dev') throw new Error('Invalid mobile OTA channel');
    const required = (name: string): string => {
        const value = process.env[name];
        if (!value) throw new Error(`Set ${name}`);
        return value;
    };
    if (action === '--check-dev' && !outdir) await checkDevMobileOta();
    else {
        if (!outdir) throw new Error('Set an output directory');
        if (options.length && action !== '--prepare' && action !== '--dry-run') throw new Error('Unexpected options');
        if (action === '--prepare') await prepareMobileOta(outdir, channel, values.get('--revision'));
        else if (action === '--sign')
            await signMobileOta(outdir, required('CLOWDY_OTA_SIGNING_KEY'), required('CLOWDY_OTA_PUBLIC_KEY'));
        else if (action === '--publish') await publishMobileOta(outdir, required('CLOWDY_OTA_PUBLIC_KEY'));
        else if (action === '--dry-run') await dryRunMobileOta(outdir, channel, values.get('--revision'));
        else throw new Error('Use --check-dev, --prepare, --sign, --publish or --dry-run');
    }
}
