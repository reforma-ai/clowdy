import { afterEach, beforeEach, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    installedReleaseSource,
    RELEASE_SOURCE_FILE,
    type ReleaseSource,
    readAutoUpdateSetting,
    readServerReleaseChannel,
    writeAutoUpdateSetting,
    writeServerReleaseChannel,
} from './auto-update-setting';

const key = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
const STABLE = key();
const NIGHTLY = key();
const repo = 'fixture/clowdy';
const stable: ReleaseSource = { repo, publicKey: STABLE, otherPublicKey: NIGHTLY };
const nightly: ReleaseSource = { repo, publicKey: NIGHTLY, channel: 'dev', otherPublicKey: STABLE };
let dir: string;

/** Installs a package that carries `source`, as an upgrade does. */
async function install(version: number, source?: ReleaseSource): Promise<void> {
    const release = join(dir, 'releases', String(version));
    await mkdir(release, { recursive: true });
    await writeFile(join(release, 'VERSION'), `${version}\n`);
    if (source) await writeFile(join(release, RELEASE_SOURCE_FILE), JSON.stringify(source));
    await rm(join(dir, 'current'), { force: true });
    await symlink(`releases/${version}`, join(dir, 'current'));
}

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clowdy-release-channel-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('a server follows the channel it was installed from until one is chosen', async () => {
    await install(1, stable);
    expect(await readServerReleaseChannel(dir)).toEqual({ channel: 'stable' });
    expect(await writeServerReleaseChannel(dir, 'dev')).toEqual({ channel: 'dev' });
    expect(await installedReleaseSource(dir)).toEqual(nightly);
});

test('the choice outlives upgrades in both directions', async () => {
    await install(1, stable);
    await writeServerReleaseChannel(dir, 'dev');
    await install(2, nightly);
    expect(await installedReleaseSource(dir)).toEqual(nightly);
    await writeServerReleaseChannel(dir, 'stable');
    expect(await installedReleaseSource(dir)).toEqual(stable);
    await install(3, stable);
    expect(await installedReleaseSource(dir)).toEqual(stable);
});

test('a package without the key of the other channel refuses it and keeps its own', async () => {
    await install(1, { repo, publicKey: STABLE });
    await expect(writeServerReleaseChannel(dir, 'dev')).rejects.toThrow();
    expect(await readServerReleaseChannel(dir)).toEqual({ channel: 'stable' });
    // A rollback to such a package must not leave the server without updates.
    await writeFile(join(dir, 'release-channel'), 'dev\n');
    expect(await installedReleaseSource(dir)).toEqual({ repo, publicKey: STABLE });
});

test('an unreadable choice is ignored', async () => {
    await install(1, stable);
    await writeFile(join(dir, 'release-channel'), 'beta\n');
    expect(await readServerReleaseChannel(dir)).toEqual({ channel: 'stable' });
});

test('a host that does not update itself has no channel', async () => {
    await install(1);
    expect(await readServerReleaseChannel(dir)).toBeUndefined();
    expect(await writeServerReleaseChannel(dir, 'dev')).toBeUndefined();
});

test('the channel and automatic updates are separate and leave no temporary files', async () => {
    await install(1, stable);
    await writeAutoUpdateSetting(dir, true);
    await writeServerReleaseChannel(dir, 'dev');
    expect(await readAutoUpdateSetting(dir)).toEqual({ enabled: true });
    expect((await readdir(dir)).sort()).toEqual(['auto-update', 'current', 'release-channel', 'releases']);
});
