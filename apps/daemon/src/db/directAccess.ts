import { createHash } from 'node:crypto';

import type { Database } from 'bun:sqlite';

function revocationKey(token: string): string {
    return `directAccessRevoked:${createHash('sha256').update(token).digest('hex')}`;
}

/** Keep only the digest, so a restart cannot restore a revoked direct credential. */
export function isDirectAccessRevoked(db: Database, token: string): boolean {
    return db.query('SELECT 1 FROM app_settings WHERE key = ?').get(revocationKey(token)) !== null;
}

export function revokeDirectAccess(db: Database, token: string): void {
    db.query("INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, 'true')").run(revocationKey(token));
}

export interface DesktopDirectSetting {
    host: string;
    port: number;
    digest: string;
}

export function readDesktopDirect(db: Database): DesktopDirectSetting | undefined {
    const row = db.query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'desktopDirect'").get();
    if (!row) return undefined;

    // A damaged or edited row leaves access off rather than stopping the daemon or accepting a malformed digest.
    try {
        const value: unknown = JSON.parse(row.value);
        const setting = value as Partial<DesktopDirectSetting> | null;

        return typeof setting?.host === 'string' &&
            typeof setting.port === 'number' &&
            Number.isInteger(setting.port) &&
            setting.port >= 1 &&
            setting.port <= 65535 &&
            typeof setting.digest === 'string' &&
            /^[a-f0-9]{64}$/.test(setting.digest)
            ? { host: setting.host, port: setting.port, digest: setting.digest }
            : undefined;
    } catch {
        return undefined;
    }
}

export function writeDesktopDirect(db: Database, setting: DesktopDirectSetting | undefined): void {
    if (!setting) {
        db.query("DELETE FROM app_settings WHERE key = 'desktopDirect'").run();
        return;
    }
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('desktopDirect', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify(setting));
}
