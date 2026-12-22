import { readFileSync } from 'node:fs';
import { parseOsReleaseDistro } from '@clowdy/protocol';

const OS_RELEASE_PATH = '/etc/os-release';

let cachedDistro: string | null | undefined;

function defaultReadOsRelease(): string | undefined {
    try {
        return readFileSync(OS_RELEASE_PATH, 'utf8');
    } catch {
        return undefined;
    }
}

/**
 * Reads and normalizes the Linux distribution ID from `/etc/os-release` once per process.
 * Returns `undefined` on non-Linux platforms or when `/etc/os-release` cannot be read or has no valid ID.
 */
export function detectLinuxDistro(
    platform: NodeJS.Platform = process.platform,
    readOsRelease: () => string | undefined = defaultReadOsRelease
): string | undefined {
    if (platform !== 'linux') return undefined;
    if (readOsRelease !== defaultReadOsRelease) {
        const content = readOsRelease();
        return content ? parseOsReleaseDistro(content) : undefined;
    }
    if (cachedDistro === undefined) {
        const content = defaultReadOsRelease();
        cachedDistro = content ? (parseOsReleaseDistro(content) ?? null) : null;
    }
    return cachedDistro ?? undefined;
}
