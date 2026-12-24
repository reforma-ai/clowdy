import { createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export const RELEASE_SOURCE_FILE = 'RELEASE-SOURCE.json';
const SETTING_FILE = 'auto-update';

export interface ReleaseSource {
    repo: string;
    publicKey: string;
    channel?: 'dev';
}

export function validateReleaseSource({ repo, publicKey, channel }: ReleaseSource): ReleaseSource {
    if (!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)) throw new Error('Invalid release repository');
    if (channel !== undefined && channel !== 'dev') throw new Error('Invalid release channel');
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519' || !publicKey.startsWith('-----BEGIN PUBLIC KEY-----'))
        throw new Error('Invalid Ed25519 release public key');
    return { repo, publicKey: key.export({ type: 'spki', format: 'pem' }).toString(), ...(channel ? { channel } : {}) };
}

function optionalFile(path: string): Promise<string | undefined> {
    return readFile(path, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    });
}

/** An execution-only installation must currently run a package carrying the release trust anchor. */
export async function installedReleaseSource(serverDir: string): Promise<ReleaseSource | undefined> {
    if (!isAbsolute(serverDir)) return undefined;
    const current = await readlink(join(serverDir, 'current')).catch(() => undefined);
    const version = current && /^releases\/([1-9][0-9]*)$/.exec(current)?.[1];
    if (!version || !Number.isSafeInteger(Number(version))) return undefined;
    const release = join(serverDir, 'releases', version);
    const [installedVersion, roles, source] = await Promise.all([
        optionalFile(join(release, 'VERSION')),
        optionalFile(join(serverDir, 'roles')),
        optionalFile(join(release, RELEASE_SOURCE_FILE)),
    ]);
    if (installedVersion?.trim() !== version || (roles?.trim() ?? 'daemon') !== 'daemon' || !source) return undefined;
    try {
        return validateReleaseSource(JSON.parse(source) as ReleaseSource);
    } catch {
        return undefined;
    }
}

export async function readAutoUpdateSetting(serverDir: string): Promise<{ enabled: boolean } | undefined> {
    if (!(await installedReleaseSource(serverDir))) return undefined;
    return { enabled: (await optionalFile(join(serverDir, SETTING_FILE)))?.trim() === 'on' };
}

export async function writeAutoUpdateSetting(serverDir: string, enabled: boolean): Promise<{ enabled: boolean }> {
    if (!(await installedReleaseSource(serverDir))) throw new Error('Automatic updates are unavailable on this host');
    const staging = await mkdtemp(join(serverDir, '.auto-update-setting-'));
    try {
        const path = join(staging, SETTING_FILE);
        await writeFile(path, enabled ? 'on\n' : 'off\n', { mode: 0o600 });
        await rename(path, join(serverDir, SETTING_FILE));
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
    return { enabled };
}
