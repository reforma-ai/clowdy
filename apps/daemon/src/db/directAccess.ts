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
