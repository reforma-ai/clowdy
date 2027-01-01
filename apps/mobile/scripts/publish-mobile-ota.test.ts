// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { sha256, signMobileManifest } from './mobile-ota-manifest';
import {
    checkDevMobileOta,
    crc32,
    dryRunMobileOta,
    mobileWebChangedSince,
    prepareMobileOta,
    publishMobileOta,
    signMobileOta,
    verifyMobileOta,
    verifyMobileZip,
    writeMobileZip,
} from './publish-mobile-ota';

import type { MobileManifest } from './mobile-ota-manifest';

const github = vi.hoisted(() => ({
    createPrerelease: vi.fn(),
    deleteAsset: vi.fn(),
    downloadAsset: vi.fn(),
    downloadAssetTo: vi.fn(),
    releaseAssets: vi.fn(),
    releaseAssetDetails: vi.fn(),
    uploadAssets: vi.fn(),
}));
vi.mock('../../desktop/scripts/github', () => github);
const keys = generateKeyPairSync('ed25519');
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('CLOWDY_OTA_SIGNING_KEY', '');
    onTestFinished(() => vi.unstubAllEnvs());
});
async function temporary() {
    const dir = await mkdtemp(path.join(tmpdir(), 'mobile-ota-test-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    return dir;
}
async function fixture() {
    const root = await temporary();
    const outdir = path.join(root, 'out');
    const git = (...args: string[]) =>
        execFileSync(
            'git',
            ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
            { cwd: root, encoding: 'utf8' }
        ).trim();
    await mkdir(path.join(root, 'apps/mobile/dist/assets'), { recursive: true });
    await writeFile(path.join(root, 'apps/mobile/package.json'), '{"version":"0.2.0"}');
    await writeFile(path.join(root, 'apps/mobile/dist/index.html'), '<html>hello</html>');
    await writeFile(path.join(root, 'apps/mobile/dist/assets/é.js'), 'export const hello = 1;');
    git('init', '-q');
    git('add', 'apps/mobile/package.json');
    git('commit', '-qm', 'Shell');
    return { root, outdir, git };
}
async function prepared() {
    const context = await fixture();
    const manifest = await prepareMobileOta(context.outdir, 'dev', 'HEAD', context.root);
    await signMobileOta(context.outdir, privateKey, publicKey);
    return { ...context, manifest };
}

it('writes deterministic standard ZIPs readable by unzip and Python, including UTF-8 paths', async () => {
    const { root, outdir, manifest } = await prepared();
    const archivePath = path.join(outdir, manifest.archive.name);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(execFileSync('unzip', ['-t', archivePath], { encoding: 'utf8' })).toContain('No errors detected');
    expect(execFileSync('python3', ['-m', 'zipfile', '-t', archivePath], { encoding: 'utf8' })).toContain(
        'Done testing'
    );
    const extracted = path.join(root, 'extracted');
    execFileSync('python3', ['-m', 'zipfile', '-e', archivePath, extracted]);
    expect(await readFile(path.join(extracted, 'assets/é.js'), 'utf8')).toBe('export const hello = 1;');
    const original = await readFile(archivePath);
    await prepareMobileOta(outdir, 'dev', 'HEAD', root);
    expect(await readFile(archivePath)).toEqual(original);
    expect(await verifyMobileOta(outdir, publicKey)).toEqual(manifest);
});

it('reads minShell and commit count at the selected revision', async () => {
    const { root, outdir, git } = await fixture();
    const revision = git('rev-parse', 'HEAD');
    await writeFile(path.join(root, 'apps/mobile/package.json'), '{"version":"0.3.0"}');
    git('commit', '-am', 'New shell');
    expect(await prepareMobileOta(outdir, 'stable', revision, root)).toMatchObject({ version: 1, minShell: '0.2.0' });
    expect(await prepareMobileOta(outdir, 'stable', 'HEAD', root)).toMatchObject({ version: 2, minShell: '0.3.0' });
});

it('rejects symlinks and missing index.html during preparation', async () => {
    const { root, outdir } = await fixture();
    const index = path.join(root, 'apps/mobile/dist/index.html');
    await rm(index);
    await expect(prepareMobileOta(outdir, 'dev', 'HEAD', root)).rejects.toThrow('manifest');
    await symlink('../package.json', index);
    await expect(prepareMobileOta(outdir, 'dev', 'HEAD', root)).rejects.toThrow('regular');
});

it('does not write discovery when signing key or ZIP verification fails', async () => {
    const { outdir, manifest } = await prepared();
    await rm(path.join(outdir, 'manifest.json'));
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await expect(signMobileOta(outdir, privateKey, other)).rejects.toThrow('release key');
    await writeFile(path.join(outdir, manifest.archive.name), 'tampered');
    await expect(signMobileOta(outdir, privateKey, publicKey)).rejects.toThrow('mismatch');
    await expect(readFile(path.join(outdir, 'manifest.json'))).rejects.toThrow();
});

it.each(['crc', 'central', 'symlink', 'duplicate', 'extra', 'missing'])(
    'rejects a ZIP with %s corruption even with its updated archive hash',
    async kind => {
        const { outdir, manifest } = await prepared();
        let zip = await readFile(path.join(outdir, manifest.archive.name));
        const central = zip.readUInt32LE(zip.length - 6);
        if (kind === 'crc') zip[14] ^= 1;
        if (kind === 'central') zip[central] ^= 1;
        if (kind === 'symlink') zip.writeUInt32LE(0xa1ff0000, central + 38);
        if (kind === 'extra')
            zip = writeMobileZip([
                { name: 'index.html', data: Buffer.from('<html>hello</html>') },
                { name: 'extra', data: Buffer.from('x') },
            ]);
        if (kind === 'missing') zip = writeMobileZip([{ name: 'index.html', data: Buffer.from('<html>hello</html>') }]);
        if (kind === 'duplicate') {
            const second = central + 46 + zip.readUInt16LE(central + 28);
            zip.writeUInt32LE(zip.readUInt32LE(central + 42), second + 42);
        }
        const updated = { ...manifest, archive: { ...manifest.archive, sha256: sha256(zip), size: zip.length } };
        expect(() => verifyMobileZip(zip, updated)).toThrow();
    }
);

it('uploads immutable archive before discovery and retains the previously announced archive', async () => {
    const { outdir, manifest } = await prepared();
    const candidate: MobileManifest = {
        ...manifest,
        version: 10,
        archive: { ...manifest.archive, name: 'mobile-bundle-10.zip' },
    };
    await writeFile(
        path.join(outdir, candidate.archive.name),
        await readFile(path.join(outdir, manifest.archive.name))
    );
    await writeFile(path.join(outdir, 'manifest.json'), JSON.stringify(signMobileManifest(candidate, privateKey)));
    const previous = { ...candidate, version: 8, archive: { ...candidate.archive, name: 'mobile-bundle-8.zip' } };
    github.downloadAsset.mockResolvedValue(JSON.stringify(signMobileManifest(previous, privateKey)));
    github.releaseAssets.mockResolvedValue([
        'manifest.json',
        'mobile-bundle-7.zip',
        'mobile-bundle-8.zip',
        'mobile-bundle-9.zip',
        'unrelated',
    ]);
    await publishMobileOta(outdir, publicKey);
    expect(github.uploadAssets.mock.calls).toEqual([
        ['mobile-ota-dev', [path.join(outdir, candidate.archive.name)]],
        ['mobile-ota-dev', [path.join(outdir, 'manifest.json')], true],
    ]);
    expect(github.deleteAsset.mock.calls).toEqual([
        ['mobile-ota-dev', 'mobile-bundle-9.zip'],
        ['mobile-ota-dev', 'mobile-bundle-7.zip'],
    ]);
    expect(github.deleteAsset.mock.invocationCallOrder[0]).toBeGreaterThan(
        github.uploadAssets.mock.invocationCallOrder[1]
    );
});

it('creates the moving prerelease when missing', async () => {
    const { outdir } = await prepared();
    await publishMobileOta(outdir, publicKey);
    expect(github.createPrerelease).toHaveBeenCalledWith(expect.objectContaining({ tag: 'mobile-ota-dev' }));
});

it.each([true, false])('reuses an existing immutable ZIP only when byte-identical: %s', async identical => {
    const { outdir, manifest } = await prepared();
    github.releaseAssets.mockResolvedValue([manifest.archive.name]);
    github.downloadAssetTo.mockImplementation(async (_tag, name, dir) =>
        writeFile(path.join(dir, name), identical ? await readFile(path.join(outdir, name)) : Buffer.from('wrong'))
    );
    if (identical) {
        await publishMobileOta(outdir, publicKey);
        expect(github.uploadAssets).toHaveBeenCalledTimes(1);
    } else {
        await expect(publishMobileOta(outdir, publicKey)).rejects.toThrow('byte-identical');
        expect(github.uploadAssets).not.toHaveBeenCalled();
    }
});

it('never moves discovery backwards or publishes corrupted artifacts', async () => {
    const { outdir, manifest } = await prepared();
    github.downloadAsset.mockResolvedValue(
        JSON.stringify(
            signMobileManifest(
                { ...manifest, version: 2, archive: { ...manifest.archive, name: 'mobile-bundle-2.zip' } },
                privateKey
            )
        )
    );
    await publishMobileOta(outdir, publicKey);
    expect(github.uploadAssets).not.toHaveBeenCalled();
    await writeFile(path.join(outdir, manifest.archive.name), 'bad');
    await expect(publishMobileOta(outdir, publicKey)).rejects.toThrow('mismatch');
    expect(github.uploadAssets).not.toHaveBeenCalled();
});

it('forbids private key exposure to prepare and publish', async () => {
    const { root, outdir } = await fixture();
    vi.stubEnv('CLOWDY_OTA_SIGNING_KEY', privateKey);
    await expect(prepareMobileOta(outdir, 'dev', 'HEAD', root)).rejects.toThrow('without');
    await expect(publishMobileOta(outdir, publicKey)).rejects.toThrow('without');
});

it.each(['notes.md', 'apps/mobile/src/app.ts', 'apps/mobile/android/gradle.properties', 'packages/app/src/app.ts'])(
    'checks web inputs after the last published count: %s',
    async file => {
        const { root, git } = await fixture();
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), 'new');
        git('add', file);
        git('commit', '-qm', 'Next');
        expect(await mobileWebChangedSince(1, 'HEAD', root)).toBe(file.includes('/src/'));
        expect(await mobileWebChangedSince(2, 'HEAD', root)).toBe(false);
    }
);

it('allows the first Nightly OTA before shell 0.2.0 ships and writes GITHUB_OUTPUT', async () => {
    const { root } = await fixture();
    const output = path.join(root, 'output');
    vi.stubEnv('GITHUB_OUTPUT', output);
    const notice = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => notice.mockRestore());
    await expect(checkDevMobileOta(root)).resolves.toBe(true);
    expect(await readFile(output, 'utf8')).toBe('build=true\n');
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Publishing is allowed'));
});

it('runs prepare, throwaway sign and verify end to end without release credentials', async () => {
    const { root, outdir } = await fixture();
    await expect(dryRunMobileOta(outdir, 'dev', 'HEAD', root)).resolves.toMatchObject({
        target: 'mobile',
        channel: 'dev',
        version: 1,
        minShell: '0.2.0',
    });
    const raw = JSON.parse(await readFile(path.join(outdir, 'manifest.json'), 'utf8')) as { signature: string };
    expect(Buffer.from(raw.signature, 'base64')).toHaveLength(64);
});

it('writes build=false for an unchanged published dev bundle and build=true for changed web inputs', async () => {
    const { root, manifest, git } = await prepared();
    const output = path.join(root, 'output');
    vi.stubEnv('GITHUB_OUTPUT', output);
    const notice = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => notice.mockRestore());
    github.downloadAsset.mockImplementation(async (tag: string) =>
        tag === 'mobile-ota-dev'
            ? JSON.stringify(signMobileManifest(manifest, privateKey))
            : JSON.stringify({ shellVersion: '0.1.0' })
    );
    await expect(checkDevMobileOta(root)).resolves.toBe(false);
    await mkdir(path.join(root, 'apps/mobile/src'), { recursive: true });
    await writeFile(path.join(root, 'apps/mobile/src/app.ts'), 'new web');
    git('add', 'apps/mobile/src');
    git('commit', '-qm', 'Web update');
    await expect(checkDevMobileOta(root)).resolves.toBe(true);
    expect(await readFile(output, 'utf8')).toBe('build=false\nbuild=true\n');
});

it('does not replace discovery after an immutable upload fails', async () => {
    const { outdir } = await prepared();
    github.releaseAssets.mockResolvedValue([]);
    github.uploadAssets.mockRejectedValueOnce(new Error('upload failed'));
    await expect(publishMobileOta(outdir, publicKey)).rejects.toThrow('upload failed');
    expect(github.uploadAssets).toHaveBeenCalledTimes(1);
    expect(github.deleteAsset).not.toHaveBeenCalled();
});

it('rejects a same-version manifest conflict before publishing', async () => {
    const { outdir, manifest } = await prepared();
    github.downloadAsset.mockResolvedValue(
        JSON.stringify(signMobileManifest({ ...manifest, minShell: '0.3.0' }, privateKey))
    );
    await expect(publishMobileOta(outdir, publicKey)).rejects.toThrow('different manifest');
    expect(github.uploadAssets).not.toHaveBeenCalled();
});

it.each([8, 10, undefined])(
    'retains the newest available older archive when announced version %s is missing or current',
    async announcedVersion => {
        const { outdir, manifest } = await prepared();
        const candidate: MobileManifest = {
            ...manifest,
            version: 10,
            archive: { ...manifest.archive, name: 'mobile-bundle-10.zip' },
        };
        await writeFile(
            path.join(outdir, candidate.archive.name),
            await readFile(path.join(outdir, manifest.archive.name))
        );
        await writeFile(path.join(outdir, 'manifest.json'), JSON.stringify(signMobileManifest(candidate, privateKey)));
        if (announcedVersion !== undefined) {
            const announced = {
                ...candidate,
                version: announcedVersion,
                archive: { ...candidate.archive, name: `mobile-bundle-${announcedVersion}.zip` },
            };
            github.downloadAsset.mockResolvedValue(JSON.stringify(signMobileManifest(announced, privateKey)));
        }
        github.releaseAssets.mockResolvedValue([
            'manifest.json',
            'mobile-bundle-7.zip',
            'mobile-bundle-9.zip',
            'mobile-bundle-11.zip',
            'unrelated',
        ]);
        await publishMobileOta(outdir, publicKey);
        expect(github.deleteAsset.mock.calls).toEqual([['mobile-ota-dev', 'mobile-bundle-7.zip']]);
        expect(github.uploadAssets).toHaveBeenCalledWith('mobile-ota-dev', [path.join(outdir, 'manifest.json')], true);
    }
);

it('retries half-uploaded archive and discovery assets before uploading replacements', async () => {
    const { outdir, manifest } = await prepared();
    github.releaseAssetDetails.mockResolvedValue([
        { name: manifest.archive.name, state: 'starter', size: 0 },
        { name: 'manifest.json', state: 'starter', size: 0 },
    ]);
    github.releaseAssets.mockResolvedValue([manifest.archive.name, 'manifest.json']);
    await publishMobileOta(outdir, publicKey);
    expect(github.deleteAsset.mock.calls).toEqual([
        ['mobile-ota-dev', manifest.archive.name],
        ['mobile-ota-dev', 'manifest.json'],
    ]);
    expect(github.downloadAssetTo).not.toHaveBeenCalled();
    expect(github.uploadAssets).toHaveBeenCalledTimes(2);
    expect(Math.max(...github.deleteAsset.mock.invocationCallOrder)).toBeLessThan(
        github.uploadAssets.mock.invocationCallOrder[0]
    );
});

it.each([
    { file: 'apps/mobile/android/native.kt', shellVersion: '0.2.0', build: false },
    { file: 'apps/mobile/ios/native.swift', shellVersion: '0.2.0', build: false },
    { file: 'apps/mobile/capacitor.config.ts', shellVersion: '0.2.0', build: false },
    { file: 'apps/mobile/src/web.ts', shellVersion: '0.2.0', build: true },
    { file: 'apps/mobile/android/native.kt', shellVersion: '0.1.349', build: true },
    { file: 'bun.lock', shellVersion: '0.2.0', build: false },
])('guards same-version native changes: %j', async ({ file, shellVersion, build }) => {
    const { root, git } = await fixture();
    await writeFile(
        path.join(root, 'apps/mobile/package.json'),
        JSON.stringify({ version: '0.2.0', dependencies: { '@capacitor/core': '9' } })
    );
    await writeFile(path.join(root, 'bun.lock'), '{"packages":{"@capacitor/core":["9"]}}');
    git('add', 'apps/mobile/package.json', 'bun.lock');
    git('commit', '-qm', 'Published native shell');
    const revision = git('rev-parse', 'HEAD');
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), file === 'bun.lock' ? '{"packages":{"@capacitor/core":["10"]}}' : 'changed');
    git('add', file);
    git('commit', '-qm', 'Candidate');
    github.downloadAsset.mockImplementation(async (tag: string) =>
        tag === 'mobile' ? JSON.stringify({ shellVersion, version: '0.2.6800', revision }) : undefined
    );
    const output = path.join(root, 'output');
    vi.stubEnv('GITHUB_OUTPUT', output);
    const notice = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => notice.mockRestore());
    expect(await checkDevMobileOta(root)).toBe(build);
    expect(await readFile(output, 'utf8')).toBe(`build=${build}\n`);
    if (!build) expect(notice).toHaveBeenCalledWith(expect.stringContaining('Native mobile shell changed since 0.2.0'));
});
