import { createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import type { ReleaseChannel, ServerAutoUpdateSettings, ServerReleaseChannel } from '@clowdy/protocol';

export const RELEASE_SOURCE_FILE = 'RELEASE-SOURCE.json';
const SETTING_FILE = 'auto-update';
const CHANNEL_FILE = 'release-channel';

export interface ReleaseSource {
    repo: string;
    publicKey: string;
    channel?: 'dev';
    /** The key of the other channel. Only a signed package says it, so nobody can point a server at releases of their own. */
    otherPublicKey?: string;
}

function validKey(publicKey: string): string {
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519' || !publicKey.startsWith('-----BEGIN PUBLIC KEY-----'))
        throw new Error('Invalid Ed25519 release public key');
    return key.export({ type: 'spki', format: 'pem' }).toString();
}

export function validateReleaseSource({ repo, publicKey, channel, otherPublicKey }: ReleaseSource): ReleaseSource {
    if (!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)) throw new Error('Invalid release repository');
    if (channel !== undefined && channel !== 'dev') throw new Error('Invalid release channel');
    return {
        repo,
        publicKey: validKey(publicKey),
        ...(channel ? { channel } : {}),
        ...(otherPublicKey ? { otherPublicKey: validKey(otherPublicKey) } : {}),
    };
}

const channelOf = ({ channel }: ReleaseSource): ReleaseChannel => channel ?? 'stable';

/** The same releases on `channel`, or `undefined` when the package does not carry its key. */
function onChannel(source: ReleaseSource, channel: ReleaseChannel): ReleaseSource | undefined {
    if (channelOf(source) === channel) return source;
    const { repo, publicKey, otherPublicKey } = source;
    if (!otherPublicKey) return undefined;
    return {
        repo,
        publicKey: otherPublicKey,
        ...(channel === 'dev' ? { channel } : {}),
        otherPublicKey: publicKey,
    };
}

function optionalFile(path: string): Promise<string | undefined> {
    return readFile(path, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    });
}

/**
 * Where the updates of an execution-only installation come from. It must currently run a package carrying the release trust anchor. The channel chosen for this
 * server wins over the one it was installed from.
 */
export async function installedReleaseSource(serverDir: string): Promise<ReleaseSource | undefined> {
    if (!isAbsolute(serverDir)) return undefined;
    const current = await readlink(join(serverDir, 'current')).catch(() => undefined);
    const version = current && /^releases\/([1-9][0-9]*)$/.exec(current)?.[1];
    if (!version || !Number.isSafeInteger(Number(version))) return undefined;
    const release = join(serverDir, 'releases', version);
    const [installedVersion, roles, source, chosen] = await Promise.all([
        optionalFile(join(release, 'VERSION')),
        optionalFile(join(serverDir, 'roles')),
        optionalFile(join(release, RELEASE_SOURCE_FILE)),
        optionalFile(join(serverDir, CHANNEL_FILE)),
    ]);
    if (installedVersion?.trim() !== version || (roles?.trim() ?? 'daemon') !== 'daemon' || !source) return undefined;
    try {
        const installed = validateReleaseSource(JSON.parse(source) as ReleaseSource);
        const channel = chosen?.trim();
        return ((channel === 'stable' || channel === 'dev') && onChannel(installed, channel)) || installed;
    } catch {
        return undefined;
    }
}

export async function readAutoUpdateSetting(serverDir: string): Promise<ServerAutoUpdateSettings | undefined> {
    if (!(await installedReleaseSource(serverDir))) return undefined;
    return { enabled: (await optionalFile(join(serverDir, SETTING_FILE)))?.trim() === 'on' };
}

/** Replaces a setting file at once, so a check that runs meanwhile reads the old or the new choice. */
async function writeSetting(serverDir: string, name: string, value: string): Promise<void> {
    const staging = await mkdtemp(join(serverDir, '.auto-update-setting-'));
    try {
        const path = join(staging, name);
        await writeFile(path, `${value}\n`, { mode: 0o600 });
        await rename(path, join(serverDir, name));
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

export async function writeAutoUpdateSetting(serverDir: string, enabled: boolean): Promise<ServerAutoUpdateSettings> {
    if (!(await installedReleaseSource(serverDir))) throw new Error('Automatic updates are unavailable on this host');
    await writeSetting(serverDir, SETTING_FILE, enabled ? 'on' : 'off');
    return { enabled };
}

/** The channel this server follows, or `undefined` on a host that does not update itself from releases. */
export async function readServerReleaseChannel(serverDir: string): Promise<ServerReleaseChannel | undefined> {
    const source = await installedReleaseSource(serverDir);
    return source && { channel: channelOf(source) };
}

/** Throws when the installed package cannot verify the releases of `channel`: a newer one of its own channel brings the key. */
export async function writeServerReleaseChannel(
    serverDir: string,
    channel: ReleaseChannel
): Promise<ServerReleaseChannel | undefined> {
    const source = await installedReleaseSource(serverDir);
    if (!source) return undefined;
    if (!onChannel(source, channel)) throw new Error('This server cannot verify the releases of that channel yet');
    await writeSetting(serverDir, CHANNEL_FILE, channel);
    return { channel };
}
