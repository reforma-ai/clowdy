import type { UpdateCheck } from '../types';

/**
 * `cursor-agent about --format json` names the newest version it can install without installing anything: `latestVersion`, with `latestStatus`
 * `update_available` when it is newer than `cliVersion` (checked on 2026-12-02 against 2026.12.02-5c6ebdc, which said `update_available` and
 * `2026.12.02-8b70b6c`). Its versions are dated, not three numbers, so they are never compared here: only the CLI's word counts. The same output has the
 * person's e-mail, which is not read.
 */
export function readCursorAbout(output: string): UpdateCheck | undefined {
    let data: unknown;

    try {
        data = JSON.parse(output);
    } catch {
        return undefined;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return undefined;
    }

    const { cliVersion, latestVersion, latestStatus } = data as Record<string, unknown>;

    if (typeof latestVersion !== 'string' || !latestVersion) {
        return undefined;
    }

    if (latestStatus === 'update_available') {
        return { latestVersion, updateAvailable: true };
    }

    // Nothing but the same version on both sides is a statement that there is nothing newer; any other status is not understood.
    return latestVersion === cliVersion ? { latestVersion, updateAvailable: false } : undefined;
}
